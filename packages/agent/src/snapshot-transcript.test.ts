import { describe, expect, it } from "vitest";
import { ExternalCliSnapshotSchema, PiSessionSnapshotSchema } from "@pressmake/protocol";
import {
  DEFAULT_COMPACTION_SUMMARY_CHARS,
  DEFAULT_HANDOFF_CHARS_PER_TURN,
  DEFAULT_PORTABLE_TRANSCRIPT_ENTRY_CHARS,
  extractPortableTranscript,
  formatTranscriptHandoffPrefix,
} from "./snapshot-transcript.js";

describe("snapshot-transcript limits (Y13)", () => {
  it("exports relaxed transcript and handoff truncation defaults", () => {
    expect(DEFAULT_PORTABLE_TRANSCRIPT_ENTRY_CHARS).toBe(1_200);
    expect(DEFAULT_HANDOFF_CHARS_PER_TURN).toBe(1_200);
    expect(DEFAULT_COMPACTION_SUMMARY_CHARS).toBe(4_000);
  });

  it("truncates extracted entries to 1_200 chars by default across pi-sdk and external CLI snapshots", () => {
    const ts = "2026-12-16T00:00:00.000Z";
    const text1500 = "A".repeat(1_500);

    const piSnap = PiSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "pi-sdk",
      provider: "openai",
      modelId: "gpt-4.1",
      headerJson: JSON.stringify({ type: "session", version: 3, id: "pi-sess-y13", timestamp: ts, cwd: "/tmp" }),
      entriesJson: JSON.stringify([
        { type: "message", id: "m1", parentId: null, timestamp: ts, message: { role: "user", content: text1500 } },
      ]),
      activeLeafId: "m1",
      savedAt: ts,
    });
    const piEntries = extractPortableTranscript(piSnap);
    expect(piEntries).toHaveLength(1);
    expect(piEntries[0]!.text).toHaveLength(1_200);

    const cliSnap = ExternalCliSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "codex-cli",
      provider: "codex-cli",
      modelId: "gpt-5.4",
      restoreCapability: "transcript-only",
      cliSessionId: null,
      payloadJson: JSON.stringify({
        transcript: [{ role: "assistant", text: text1500, at: ts }],
      }),
      activeLeafId: null,
      savedAt: ts,
    });
    const cliEntries = extractPortableTranscript(cliSnap);
    expect(cliEntries).toHaveLength(1);
    expect(cliEntries[0]!.text).toHaveLength(1_200);
    expect(extractPortableTranscript(cliSnap, { maxEntryChars: 500 })[0]!.text).toHaveLength(500);
  });

  it("preserves 1_200 chars per regular handoff turn and 4_000 chars for compaction summaries", () => {
    const ts = "2026-12-16T00:00:00.000Z";
    const summary4500 = "S".repeat(4_500);
    const turn1500 = "U".repeat(1_500);
    const prefix = formatTranscriptHandoffPrefix([
      { role: "assistant", text: summary4500, at: ts, kind: "compaction" },
      { role: "user", text: turn1500, at: ts },
    ]);
    const lines = prefix.split("\n");
    const summaryLine = lines.find((line) => line.startsWith("[Assistant]: "))!;
    const userLine = lines.find((line) => line.startsWith("[Creator]: "))!;
    expect(summaryLine.slice("[Assistant]: ".length)).toHaveLength(4_000);
    expect(userLine.slice("[Creator]: ".length)).toHaveLength(1_200);
  });
});
