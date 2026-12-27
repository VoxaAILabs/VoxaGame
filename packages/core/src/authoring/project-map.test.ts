import { describe, expect, it } from "vitest";
import { buildProjectMap, readProjectMapFiles, type ProjectMapFile } from "./index.js";

function file(path: string, text: string | object) {
  return { path, text: typeof text === "string" ? text : JSON.stringify(text) };
}

describe("project map", () => {
  it("connects a saved action to state writers, consumers, moved objects, shared assets and feedback", () => {
    const files = [
      file("design-constraints.json", {
        playDirection: { keep: "untrusted cue" },
        experienceProbe: { desktop: [{ type: "key", code: "KeyI" }], mobile: [{ type: "tap", at: { target: "ink" } }],
          metric: { name: "stamped" } },
        gameplayRule: { kind: "contrast", metric: { name: "creased" } },
        regressionProbes: [{ metric: { name: "spare" } }],
      }),
      file("src/main.ts", "if (key === 'KeyI') ++box.stamped;\nnotify('imprint');"),
      file("src/view.ts", "if (box.stamped) mark();"),
      file("src/editable-document.json", { entities: [
        { sceneId: "intro", entityId: "seal", assetSlotId: "other" },
        { sceneId: "desk", entityId: "seal", assetSlotId: "stamp" },
      ] }),
      file("src/assets.manifest.json", { slots: ["stamp", "button"].map(slotId => ({ slotId, adoptedPath: "assets/red.png" })) }),
    ];
    const result = buildProjectMap({ files, replay: { sceneId: "desk", objects: ["seal", "seal"],
      events: ["imprint", "ignore this"], metrics: ["stamped", "stamped"] } });
    expect(result.replay?.during).toEqual({ sceneId: "desk", moved: ["seal"], events: ["imprint"], metrics: ["stamped"] });
    expect(result.replay?.checks.map(c => c.path)).toEqual(["experienceProbe", "gameplayRule", "regressionProbes[0]"]);
    expect(result.replay?.checks[0]).toMatchObject({ cue: "playDirection.keep", controls: ["KeyI", "ink"] });
    expect(result.replay?.signals).toContainEqual(["imprint", "src/main.ts", 2, "literal"]);
    expect(result.replay?.feedback).toEqual([["stamped", "src/main.ts", 1, "member write"],
      ["stamped", "src/view.ts", 1, "member read"]]);
    expect(result.bindings[0]).toMatchObject({ sceneId: "desk", assetSlotId: "stamp" });
    expect(result.bindings[0]?.matchesId).toBeUndefined();
    expect(result.slots.map(s => s.slotId)).toEqual(["stamp"]);
    expect(result.review.sharedSlots[0]?.slotId).toBe("button");
    expect(JSON.stringify(result)).not.toMatch(/untrusted cue|ignore this/);
  });

  it("indexes declared action outcomes and keeps simultaneous changes and uncertain sources visible", () => {
    const files = [
      file("design-constraints.json", {
        experienceProbe: { metric: { name: "score" } },
        regressionProbes: [{ metric: { name: "old" } }],
        actionProbes: ["stamp", "label", "signal", "lost"].map(metric => ({
          action: "untrusted words", outcome: { metric, operator: "eq", value: 1 },
        })),
      }),
      file("src/main.ts", "s.score++; s.stamp++; s.label++;"),
      ...Array.from({ length: 10 }, (_, i) => file("display" + i + ".ts", "show(s.signal)")),
    ];
    const base = buildProjectMap({ files });
    expect(base.preserve.metrics).toEqual(["score", "stamp", "label", "signal"]);
    expect(base.locations.some(l => l.name === "signal")).toBe(true);
    const sample = buildProjectMap({ files, observedMetrics: ["signal", "label", "lost", "notDeclared"] });
    expect(sample.snapshot).toBe(base.snapshot);
    expect(sample.observedMetrics).toEqual(["signal", "label", "lost"]);
    expect(sample.locations.slice(0, 2).map(l => l.name)).toEqual(["signal", "label"]);
    expect(sample.unknown).toEqual(expect.arrayContaining(["read clue only, write site not found",
      "observed metric not located", "multiple possible metric sites"]));
    expect(JSON.stringify(sample)).not.toMatch(/notDeclared|untrusted words|show\(s/);
  });

  it("ranks co-used settings ahead of homonymous fields while retaining both as possible", () => {
    const files = [
      file("src/config.json", { values: { impulse: 2, drag: 3 } }),
      file("a.ts", "particle.impulse = other.impulse"),
      file("z.ts", "body.apply(params.impulse, params.drag)"),
    ];
    const result = buildProjectMap({ files, focus: { configKey: "impulse" } });
    expect(result.locations[0]).toMatchObject({ path: "z.ts", peerKeys: 1, confidence: "possible" });
    expect(result.locations).toContainEqual(expect.objectContaining({ path: "a.ts", confidence: "possible" }));
  });

  it("shows the last changed key's consumers before unrelated patch assignments", () => {
    const values = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 };
    const files = [file("src/config.json", { values }), file("src/main.ts",
      Object.keys(values).map(key => "params." + key + " = patch." + key).join("\n")),
    file("src/z.ts", "export function step(s) { return s.g * 5 }")];
    const result = buildProjectMap({ files, changedConfigKeys: ["g"] });
    expect(result.locations.slice(0, 3).map(l => l.name)).toEqual(["g", "g", "g"]);
    expect(result.locations[2]?.path).toBe("src/z.ts");
  });

  it("keeps a metric's change site and definition ahead of many displays and qualifies a read-only match", () => {
    const files = [file("design-constraints.json", { experienceProbe: { metric: { name: "folds" } } }),
      ...Array.from({ length: 18 }, (_, i) => file("read" + i + ".js", "if (state.folds === 2) show();"))];
    const display = buildProjectMap({ files, focus: { symbol: "folds" } });
    expect(display.unknown).toContain("read clue only, write site not found");
    files.push(file("z.ts", "state.folds++"), file("zz.ts", "export function folds() {}"));
    for (const result of [buildProjectMap({ files }), buildProjectMap({ files, focus: { event: "folds" } })]) {
      expect(result.locations.slice(0, 2).map(l => l.evidence)).toEqual(["member write", "definition"]);
      expect(result.locations[0]?.path).toBe("z.ts");
      expect(result.unknown).not.toContain("read clue only, write site not found");
    }
  });

  it("finds authored entries, exports, design metrics and reverse callers without an editable document", () => {
    const files = [
      file("voxa.project.json", { entry: "kit/z.mjs", workers: { worker: "worker.ts" } }),
      file("kit/z.mjs", "import { test } from '../plain.js';\nimport '../data.json';"),
      file("worker.ts", "export { test } from './plain.js';"),
      file("plain.ts", "import './sub';\nexport function test(s) { return s.folds; }"),
      file("sub/index.ts", "import '../plain';"),
      file("data.json", { raw: "private-note" }),
      file("design-constraints.json", { experienceProbe: { metric: { name: "folds" } },
        lockedRules: [{ id: "rule-a", statement: "private-note" }] }),
      file("src/main.ts", "export const Detached = 0"),
    ];
    const result = buildProjectMap({ files });
    expect(result.entries.map(e => e.path)).toEqual(["kit/z.mjs", "worker.ts"]);
    expect(result.exports).toContainEqual({ path: "plain.ts", names: ["test:2"] });
    expect(result.locations).toContainEqual({ path: "plain.ts", line: 2, name: "folds", evidence: "member read", confidence: "possible" });
    expect(result.preserve.locks).toEqual(["rule-a"]);
    expect(result.dependencies).toContainEqual({ from: "kit/z.mjs", to: "data.json", line: 2 });
    expect(result.review.importers.sort()).toEqual(["kit/z.mjs", "sub/index.ts", "worker.ts"]);
    expect(JSON.stringify(result)).not.toMatch(/private-note|Detached|return s/);
    expect(buildProjectMap({ files: [...files].reverse() })).toEqual(buildProjectMap({ files }));
    const target = buildProjectMap({ files, focus: { path: "sub/index.ts" } });
    expect(target.review.importers.sort()).toEqual(["kit/z.mjs", "plain.ts", "worker.ts"]);
  });

  it("keeps duplicate identities and shared tuning and media visible without choosing one", () => {
    const files = [
      file("src/editable-document.json", { cameraEntityId: "eye", entities: [
        { entityId: "eye", sceneId: "day", tuningKeys: ["distance"], assetSlotId: "a", editableProps: [{ key: "tone" }] },
        { entityId: "eye", sceneId: "night", tuningKeys: ["height"] },
        { entityId: "rear", sceneId: "day", tuningKeys: ["distance"] },
        { entityId: "rim", sceneId: "day", assetSlotId: "b" },
      ] }),
      file("src/config.json", { specs: [{ key: "distance" }], values: { distance: 3 } }),
      file("src/assets.manifest.json", { slots: ["a", "b"].map(slotId => ({ slotId, adoptedPath: "assets/wave.png" })) }),
      file("entry.js", "import './p';\nview['distance'] = 4;\nif (view.distance === 4) frame();"),
      file("p.ts", "export const eye = v => v.distance + v.distance;\nlog(v.distance)"),
    ];
    const broad = buildProjectMap({ files, focus: { objectId: "eye" } });
    expect(broad.unknown).toContain("multiple object declarations");
    expect(broad.bindings.filter(b => b.matchesId)).toHaveLength(2);
    const narrow = buildProjectMap({ files, focus: { objectId: "eye", sceneId: "day" } });
    expect(narrow.bindings[0]).toMatchObject({ objectId: "eye", props: ["tone"], confidence: "declared" });
    expect(narrow.config).toEqual([{ key: "distance", spec: true, value: true, consumer: "possible" }]);
    expect(narrow.slots[0]?.adoptedPath).toBe("assets/wave.png");
    expect(narrow.review.otherBindings).toEqual(["rear", "rim"]);
    expect(narrow.review.sharedSlots[0]?.slotId).toBe("b");
    expect(narrow.locations).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "entry.js", line: 2, evidence: "member write" }),
      expect.objectContaining({ path: "entry.js", line: 3, evidence: "member read" }),
      expect.objectContaining({ path: "p.ts", line: 1, alsoAt: [2], evidence: "member read" }),
    ]));
    const wrong = buildProjectMap({ files, focus: { objectId: "eye", sceneId: "removed" } });
    expect(wrong.bindings).toEqual([]);
    expect(wrong.locations).toEqual([]);
    expect(wrong.unknown).toContain("object binding missing or scene mismatch");
  });

  it("keeps incomplete imports, dynamic access and duplicate paths uncertain", () => {
    const files = [
      file("src/main.ts", "import './missing'; import('../' + name); import './fork.js';\nconst x={objectId:'item', tuningKeys:['gain']}"),
      file("src/fork.js", "let x"), file("src/fork.ts", "let y"),
      file("src/config.json", "{"), file("src/editable-document.json", { entities: [null, {}] }),
      file("dup.js", "state.gain"), file("dup.js", "state.gain"),
      file("other.ts", "/* receiver.gain */ const words='receiver.gain'; // a.gain\nconst re=/receiver.gain/;"),
    ];
    const result = buildProjectMap({ files, focus: { objectId: "item" } });
    expect(result.unknown).toEqual(expect.arrayContaining(["unread or duplicate files", "computed imports", "invalid src/config.json",
      "ambiguous import at src/main.ts:1", "unresolved local import at src/main.ts:1", "config use unconfirmed"]));
    expect(result.dependencies.filter(d => d.ambiguous)).toHaveLength(2);
    expect(result.config[0]?.consumer).toEqual("unknown");
    expect(result.locations.some(l => l.evidence === "member read")).toBe(false);
    expect(buildProjectMap({ files: [] }).unknown).toContain("active entry");
  });

  it("follows exact event spellings and rebuilds after renames, deletion, undo and another project", () => {
    const focus = { event: "pulse" };
    const make = (name: string) => [file("start.ts", "import './" + name + "'"), file(name + ".ts", "bus.emit('pulse')")];
    const a = make("old");
    const first = buildProjectMap({ files: a, focus });
    const changed = buildProjectMap({ files: make("next"), focus, changedPaths: ["old.ts", "next.ts", "../off.ts"] });
    expect(changed.snapshot).not.toBe(first.snapshot);
    expect(changed.recent).toEqual([{ path: "old.ts", status: "absent" }, { path: "next.ts", status: "changed" }]);
    expect(changed.locations.map(l => l.path)).toEqual(["next.ts"]);
    const independent = buildProjectMap({ files: [file("start.ts", "bus.emit('pulses')")], focus });
    expect(independent.locations).toEqual([]);
    expect(independent.unknown).toContain("no code match");
    expect(buildProjectMap({ files: a, focus })).toEqual(first);
  });

  it("indexes declared Godot resources and never resolves arbitrary paths", () => {
    const files = [
      file("project.godot", 'run/main_scene="res://world.tscn"'),
      file("world.tscn", '[ext_resource type="Script" path="res://path.gd" id="1"]'),
      file("path.gd", 'var lib = preload("res://fx.gd")\n# emit_signal("ping")'),
      file("fx.gd", 'emit_signal("ping")'),
    ];
    const result = buildProjectMap({ files, focus: { event: "ping" } });
    expect(result.entries[0]?.path).toBe("world.tscn");
    expect(result.locations.map(l => l.path)).toEqual(["fx.gd"]);
    expect(result.review.importers).toEqual(["path.gd", "world.tscn"]);
  });

  it("allows only bounded inventory reads and prioritizes declared entry over truncation", async () => {
    const paths = ["voxa.project.json", "nested/z.ts", "src/config.json", ".env", "art-source/x.ts",
      ".pressmake/x.ts", "src/.private/x.js", "src/secrets.ts", "../x.ts", "/outside.js", "media.png",
      "assets/no.json", ...Array.from({ length: 90 }, (_, i) => "d/" + i + ".ts")];
    const calls: string[] = [];
    const files: ProjectMapFile[] = await readProjectMapFiles(paths, async (path, max) => {
      calls.push(path);
      expect(max).toBeLessThanOrEqual(384 * 1024);
      if (path === "src/config.json") throw Error("not available");
      const text = path === "voxa.project.json" ? '{"entry":"nested/z.ts"}' :
        "import '../../outside.js'; export const key = 'do-not-return';";
      return new TextEncoder().encode(text);
    }, { focus: { path: "../x.ts" } });
    expect(calls).toHaveLength(80);
    expect(calls.filter(p => !p.startsWith("d/"))).toEqual(["voxa.project.json", "nested/z.ts", "src/config.json"]);
    const result = buildProjectMap({ files, focus: { symbol: "sk-sensitive123456789" } });
    expect(result.entries[0]?.path).toBe("nested/z.ts");
    expect(result.unknown).toContain("unsafe focus");
    expect(JSON.stringify(result)).not.toMatch(/do-not-return|outside|sensitive|private|secrets/);
  });
});
