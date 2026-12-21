import { parseDocument } from "yaml";

export function clipText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

export function parseSkillMarkdown(raw: string, slug: string) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let fields: Record<string, unknown> = {};
  let body = lines.join("\n").trim();
  if (lines[0] === "---") {
    const closeIndex = lines.indexOf("---", 1);
    if (closeIndex === -1) throw new Error("Skill frontmatter is missing its closing delimiter");
    const doc = parseDocument(lines.slice(1, closeIndex).join("\n"), { schema: "core" });
    if (doc.errors.length) throw doc.errors[0];
    const parsed: unknown = doc.toJS({ maxAliasCount: 0 });
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      throw new Error("Skill frontmatter must be a YAML mapping");
    }
    if (parsed) fields = parsed as Record<string, unknown>;
    body = lines.slice(closeIndex + 1).join("\n").trim();
  }
  if (!body) throw new Error("Skill markdown instructions cannot be empty");
  const name = typeof fields.name === "string" ? fields.name.trim() : "";
  const description = typeof fields.description === "string" ? fields.description.trim() : "";
  const firstBodyLine = body.split("\n").map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
  return {
    name: clipText(name || slug, 80),
    description: description ? clipText(description, 400) : clipText(firstBodyLine?.replace(/^[-*]\s*/, "") ?? "", 220),
    body,
    disableModelInvocation: fields["disable-model-invocation"] === true,
  };
}

export function parseReferenceMarkdown(raw: string, slug: string) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let fields: Record<string, unknown> = {};
  let body = lines.join("\n").trim();
  if (lines[0] === "---") {
    const closeIndex = lines.indexOf("---", 1);
    if (closeIndex === -1) throw new Error("Reference frontmatter is missing its closing delimiter");
    const doc = parseDocument(lines.slice(1, closeIndex).join("\n"), { schema: "core" });
    if (doc.errors.length) throw doc.errors[0];
    const parsed: unknown = doc.toJS({ maxAliasCount: 0 });
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
    body = lines.slice(closeIndex + 1).join("\n").trim();
  }
  if (!body) throw new Error("Reference markdown cannot be empty");
  const triggers = Array.isArray(fields.triggers)
    ? fields.triggers.flatMap((t) => (typeof t === "string" || typeof t === "number") && String(t).trim()
      ? [clipText(String(t).trim().toLowerCase(), 48)] : []).slice(0, 64)
    : [];
  return {
    name: clipText(typeof fields.name === "string" && fields.name.trim() ? fields.name.trim() : slug, 80),
    description: clipText(typeof fields.description === "string" ? fields.description.trim() : "", 300),
    triggers: [...new Set([slug, ...triggers])],
    body,
  };
}
