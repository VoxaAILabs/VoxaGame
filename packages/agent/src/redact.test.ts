import { expect, it } from "vitest";
import { redactSecrets, StreamingSecretRedactor } from "./redact.js";

it.each([
  "sorted(parts, key=lambda p: p.name)",
  "parts.sort(key = str.lower, reverse=True)",
  "sorted(parts.items(), key=by_name)",
  "items.sort(key=(a,b) => a.rank - b.rank)",
  "items.sort(key=x=>x.rank)",
  'sorted(parts, key=operator.itemgetter("name"))',
])("preserves sort callbacks in complete and streamed code: %s", code => {
  const input = JSON.stringify({ code }) + "\nkey=private-value";
  const expected = JSON.stringify({ code }) + "\nkey=[REDACTED_SECRET]";
  expect(redactSecrets(input)).toBe(expected);
  const stream = new StreamingSecretRedactor();
  expect([...input].map(ch => stream.push(ch)).join("") + stream.flush()).toBe(expected);
});

it("keeps credential detection active inside and alongside sort calls", () => {
  const fixture = "known_sort_callback";
  for (const secret of [
    "key=lambda", "key=by_name", "send(key=by_name)", "https://host.test/?key=lambda&n=1",
    'sorted(parts, key="private-value")', "parts.sort(api_key=lambda)", "token=private-value",
    "Authorization: Bearer private-value", "Bearer private-value",
    "sk-1234567890123456", "AIza0123456789abcdefghij", "sorted(parts, key=known_sort_callback)",
    "sorted(parts, key=lambda p: fetch(api_key=private-value))",
    'sorted(parts, key=lookup(api_key="private-value"))',
    'sorted(["header, key=by_name, tail"])',
    "sorted(parts, key=AIza0123456789abcdefghij)",
  ]) {
    const safe = redactSecrets(secret, [fixture]);
    expect(safe).toContain("[REDACTED_SECRET]");
    expect(safe).not.toMatch(/private-value|known_sort_callback|0123456789|key=lambda(?:$|[)&])|key=by_name/);
  }
});

it("keeps multiline sort context across chunks and clears it at flush", () => {
  const stream = new StreamingSecretRedactor();
  expect(stream.push("sorted(\n  parts,\n  ")).toBe("sorted(\n  parts,\n  ");
  expect(stream.push("key=lambda p: p.name)") + stream.flush()).toBe("key=lambda p: p.name)");
  expect(stream.push("sorted(items, ") + stream.flush()).toBe("sorted(items, ");
  expect(stream.push("key=private)") + stream.flush()).toBe("key=[REDACTED_SECRET]");
});
