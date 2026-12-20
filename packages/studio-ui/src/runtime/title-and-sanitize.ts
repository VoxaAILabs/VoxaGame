export const MAX_INSTANT_TITLE_UTF16 = 48;
export const MAX_EDITABLE_TITLE_UTF16 = 80;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LINE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const WHITESPACE_CONTROL_RE = /[\r\n\t\u2028\u2029]+/g;

const EXPLICIT_QUOTED_TITLE_RE =
  /\b(?:called|named|titled)\s+["']\s*([^"']{1,120}?)\s*["']/i;

const LEADIN_RE =
  /^(?:(?:hi|hello)[,!\s]+)?(?:please|can\s+you|could\s+you|help\s+me(?:\s+to)?|i\s+want\s+to|i'd\s+like\s+to|i\s+would\s+like\s+to|let's|lets)\s+/i;

const VERB_PATTERNS: readonly RegExp[] = [
  /^(?:make|create|build|generate|design|develop|craft|write)\s+(?:me\s+)?(?:(?:an|a|the)\b\s*)?/i,
  /^(?:an|a)\b\s+/i,
];

const QUALITY_PREFIX_RE =
  /^(?:(?:absolutely|highly|truly|ultra|extremely)\s+)*(?:breathtaking|stunning|gorgeous|beautiful|(?:ultra[- ]?)?(?:photo[- ]?)?realistic|cinematic|AAA(?:[- ]quality)?|high[- ](?:quality|fidelity|detail)|visually[- ]stunning)\b[\s,-]*/i;

const LEADING_PUNCT_RE = /^[\s,:;\-.]+/;
const TRAILING_PUNCT_RE = /[\s,:;.!?]+$/;

const INTERNAL_PATH_PATTERNS: readonly RegExp[] = [
  /\btenant\/[A-Za-z0-9_-]+\/(?:cas|manifest)\/[A-Za-z0-9._/-]+/gi,
  /\bstaging\/[A-Za-z0-9._/-]+/gi,
  /\breleases\/[a-z0-9]{12,32}\/files\/[A-Za-z0-9._/-]+/gi,
  /(?:^|[\s("'`])(?:\/Users\/|\/home\/|\/tmp\/|\/var\/|\/private\/|\/opt\/|\/etc\/)[^\s)"'`]+/gi,
  /(?:^|[\s("'`])[A-Za-z]:\\[^\s)"'`]+/g,
  /\b\.pressmake\/[A-Za-z0-9._/-]+/gi,
];

export type TitleValidationError = "empty" | "too_long" | "invalid_chars";

export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function stripLoneSurrogates(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i]!;
  }
  return out;
}

export function truncateUtf16Safe(value: string, maxUtf16: number): string {
  if (maxUtf16 <= 0) return "";
  if (value.length <= maxUtf16) return value;
  let out = "";
  for (const cp of value) {
    if (out.length + cp.length > maxUtf16) break;
    out += cp;
  }
  return out.replace(/\u200d+$/g, "").trimEnd();
}

function normalizeDisplayText(raw: string): string {
  return stripLoneSurrogates(raw)
    .replace(WHITESPACE_CONTROL_RE, " ")
    .replace(CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripCommandPrefixes(input: string): string {
  let text = input.trim().replace(LEADING_PUNCT_RE, "");
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(LEADIN_RE, "").replace(LEADING_PUNCT_RE, "").trim();
    if (next === text) break;
    text = next;
  }
  for (const pattern of VERB_PATTERNS) {
    const next = text.replace(pattern, "").replace(LEADING_PUNCT_RE, "").trim();
    if (next !== text) return next;
  }
  return text;
}

function toDisplayCase(value: string): string {
  if (!value) return value;
  return value.replace(/\b([a-z])([a-z0-9'-]*)/g, (_m, first: string, rest: string) =>
    first.toUpperCase() + rest,
  );
}

/**
 * Pure local title derivation for one-sentence creation with zero network delay.
 * Preserves explicit quoted titles and never mutates the creator prompt sent to the model.
 */
export function deriveInstantStudioTitle(
  rawPrompt: string,
  opts?: { fallbackTitle?: string; maxUtf16?: number },
): string {
  const fallback = opts?.fallbackTitle?.trim() || "Untitled Game";
  const maxUtf16 = Math.max(1, opts?.maxUtf16 ?? MAX_INSTANT_TITLE_UTF16);
  const cleaned = stripLoneSurrogates(rawPrompt)
    .replace(WHITESPACE_CONTROL_RE, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "")
    .trim();
  if (!cleaned) return fallback;

  const quoted = EXPLICIT_QUOTED_TITLE_RE.exec(cleaned)?.[1];
  if (quoted) {
    const normalized = normalizeDisplayText(quoted);
    if (normalized) return truncateUtf16Safe(normalized, maxUtf16) || fallback;
  }

  const firstSentence = cleaned.split(/[!?;\n]|\.(?:\s|$)/, 1)[0]?.trim() ?? cleaned;
  const firstClause = firstSentence.split(",", 1)[0]?.trim() || firstSentence;
  let core = stripCommandPrefixes(firstClause).replace(TRAILING_PUNCT_RE, "").trim();
  if (!core && firstSentence !== firstClause) {
    core = stripCommandPrefixes(firstSentence).replace(TRAILING_PUNCT_RE, "").trim();
  }

  let subject = core.split(/\b(?:inspired\s+by|using|based\s+on|built\s+with)\b/i, 1)[0]?.trim() ?? core;
  while (QUALITY_PREFIX_RE.test(subject)) {
    subject = subject.replace(QUALITY_PREFIX_RE, "").trim();
  }
  subject = subject.replace(/^(?:an?\s+)?[23]D\b\s*/i, "").replace(/\b(?:video\s+)?game\b.*$/i, "").trim();
  const chosen = normalizeDisplayText(subject || core);
  if (!chosen) return fallback;
  const formatted = /^[a-z]/.test(chosen) ? toDisplayCase(chosen) : chosen;
  return truncateUtf16Safe(formatted, maxUtf16) || fallback;
}

export function validateEditableTitle(
  rawTitle: string,
): { readonly ok: true; readonly title: string } | { readonly ok: false; readonly code: TitleValidationError } {
  if (typeof rawTitle !== "string") return { ok: false, code: "empty" };
  const trimmed = rawTitle.trim();
  if (!trimmed) return { ok: false, code: "empty" };
  if (trimmed.length > MAX_EDITABLE_TITLE_UTF16) return { ok: false, code: "too_long" };
  if (LINE_CONTROL_RE.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return { ok: false, code: "invalid_chars" };
  }
  return { ok: true, title: trimmed };
}

export function containsLeakedInternalPath(text: string): boolean {
  if (!text) return false;
  return INTERNAL_PATH_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/**
 * Strips raw internal storage roots, staging paths, and host filesystem paths from
 * user-facing completion summaries while keeping clean human prose readable.
 */
export function sanitizeUserFacingText(rawText: string, fallback = "Update ready."): string {
  if (typeof rawText !== "string") return fallback;
  let sanitized = stripLoneSurrogates(rawText).replace(CONTROL_CHARS_RE, " ");
  for (const pattern of INTERNAL_PATH_PATTERNS) {
    pattern.lastIndex = 0;
    sanitized = sanitized.replace(pattern, (match) => {
      const leadSpace = /^\s/.test(match) ? " " : "";
      return `${leadSpace}[workspace artifact]`;
    });
  }
  sanitized = sanitized.replace(/\s+/g, " ").trim();
  return sanitized || fallback;
}
