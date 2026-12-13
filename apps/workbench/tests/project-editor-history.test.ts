import { redo, undo } from "@codemirror/commands";
import { afterEach, expect, it, vi } from "vitest";
import { CodeEditorController } from "../src/code-editor.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function historyCommand(editor: CodeEditorController, command: typeof undo) {
  return command({
    state: editor["headlessState"]!,
    dispatch(transaction) {
      editor["headlessState"] = transaction.state;
      editor["onChange"]?.(transaction.state.doc.toString());
    },
  });
}

it("fences CodeMirror undo/redo history by project and host session even for identical file paths", () => {
  const editor = new CodeEditorController({ filePath: "src/game/audio.ts", initialDoc: "" });
  const ownerA1 = JSON.stringify(["proj-alpha", "/tmp/alpha", "sess-a-1"]);
  const ownerB1 = JSON.stringify(["proj-beta", "/tmp/beta", "sess-b-1"]);
  const ownerA2 = JSON.stringify(["proj-alpha", "/tmp/alpha", "sess-a-2"]);

  editor.setDocument("const a = 1;\n", "src/game/audio.ts", { owner: ownerA1 });
  editor.setDocument("const a = 2;\n// ALPHA_ONLY\n", "src/game/audio.ts", { owner: ownerA1 });
  expect(editor.getValue()).toBe("const a = 2;\n// ALPHA_ONLY\n");

  // Switch to another project opening the same relative path
  editor.setDocument("const b = 1;\n", "src/game/audio.ts", { owner: ownerB1 });
  editor.setDocument("const b = 2;\n// BETA_ONLY\n", "src/game/audio.ts", { owner: ownerB1 });

  // Return to alpha in a fresh host session (even with identical content/path)
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 1000);
  editor.setDocument("const a = 2;\n// ALPHA_ONLY\n", "src/game/audio.ts", { owner: ownerA2 });
  clock.mockRestore();

  // Undo/redo must never replay edits from beta or prior sessions
  expect(historyCommand(editor, undo)).toBe(false);
  expect(historyCommand(editor, redo)).toBe(false);
  expect(editor.getValue()).toBe("const a = 2;\n// ALPHA_ONLY\n");

  // Local edits within the current owner still support normal undo/redo
  editor.setDocument("const a = 2;\n// ALPHA_ONLY\n// local edit\n", "src/game/audio.ts", { owner: ownerA2 });
  expect(historyCommand(editor, undo)).toBe(true);
  expect(editor.getValue()).toBe("const a = 2;\n// ALPHA_ONLY\n");
  expect(historyCommand(editor, redo)).toBe(true);
  expect(editor.getValue()).toBe("const a = 2;\n// ALPHA_ONLY\n// local edit\n");

  editor.destroy();
});
