import { listChangedSourceEntries, type VerifiedSourceSnapshot } from "@pressmake/core";
import { buildProjectMap, readProjectMapFiles, type ProjectMap } from "@pressmake/core/authoring";
import { playMetricSlots, type DesignConstraints, type PlayMoment, type StableObjectRef } from "@pressmake/protocol";
import type { OpenProjectSession } from "../types.js";
import { baselineSamples, editBaseline } from "./edit-replay.js";

async function changedKeys(previous: VerifiedSourceSnapshot, current: string | undefined) {
  if (!current) return [];
  try {
    const before = await previous.readFile("src/config.json", 384 * 1024);
    if (!before) return [];
    const old = JSON.parse(before.toString("utf8")).values;
    const values = JSON.parse(current).values;
    return Object.keys(values).filter(k => ["number", "boolean"].includes(typeof values[k]) &&
      Object.hasOwn(old, k) && old[k] !== values[k]);
  } catch {
    return [];
  }
}

// Keep the first read useful even when the game never declared an editable entity.
// The full live map is a tool query, not a transcript of the project in every prompt.
function pointers(map: ProjectMap, parent: number | undefined) {
  const { entries, recent, bindings, locations, dependencies, review, unknown } = map;
  const modules = new Map(map.exports.map(m => [m.path, m.names]));
  const paths = [...new Set([...recent.map(r => r.path), ...locations.map(l => l.path),
    ...dependencies.map(d => d.to), ...modules.keys()])];
  return {
    snapshot: map.snapshot, entries: entries.slice(0, 3),
    ...(map.replay ? { checks: map.replay.checks.slice(0, 3), stateSites: map.replay.feedback.slice(0, 4),
      inputsAndEvents: map.replay.signals.slice(0, 3), ...(map.replay.during ? { during: map.replay.during } : {}) } : {}),
    ...(map.slots.length ? { assets: map.slots.slice(0, 3).map(s => [s.slotId, s.adoptedPath]),
      sharedSlots: map.review.sharedSlots.map(s => s.slotId) } : {}),
    ...(map.observedMetrics ? { observedMetrics: map.observedMetrics } : {}),
    ...(parent !== undefined ? { parent, changes: recent.slice(0, 5), changedKeys: map.recentKeys } : {}),
    bindings: bindings.slice(0, 3),
    possible: locations.slice(0, 5).map(l => [l.name, l.path, l.line, l.evidence]),
    modules: paths.filter(p => modules.has(p)).slice(0, 5).map(p => [p, modules.get(p)]),
    imports: dependencies.slice(0, 5).map(d => [d.from, d.line, d.to]),
    review: [...review.importers, ...review.shared.map(s => s.path)].slice(0, 4),
    unknown: unknown.slice(0, 4),
  };
}

export async function editProjectContext(
  ctx: Pick<OpenProjectSession, "project" | "ledger" | "store">,
  base: { revision: number; sourceRev: string; casVersion: number },
  selected: Pick<StableObjectRef, "objectId" | "sceneId"> | undefined,
  signal: AbortSignal,
  observation?: { design: DesignConstraints; frames: PlayMoment["frames"] } | undefined,
): Promise<string | undefined> {
  signal.throwIfAborted();
  try {
    const id = ctx.project.projectId;
    const current = ctx.ledger.getRevision(id, base.revision);
    if (!current || current.sourceRev !== base.sourceRev || current.projectId !== id || current.revision !== base.revision) return;
    const source = await ctx.store.openSourceSnapshot(base.sourceRev);
    const files = await readProjectMapFiles(source.files.map(f => f.path),
      (path, max) => source.readFile(path, max), { signal });
    const parent = current.parentRevision && ctx.ledger.getRevision(id, current.parentRevision);
    let previous: number | undefined;
    let changedPaths: string[] = [];
    let changedConfigKeys: string[] = [];
    if (parent && parent.projectId === id && parent.revision === current.parentRevision) {
      // A retired parent should lose the delta, not the current map.
      const before = await ctx.store.openSourceSnapshot(parent.sourceRev).catch(() => null);
      if (before) {
        previous = parent.revision;
        changedPaths = listChangedSourceEntries(before.files, source.files);
        if (changedPaths.includes("src/config.json")) {
          changedConfigKeys = await changedKeys(before, files.find(f => f.path === "src/config.json")?.text);
        }
      }
    }
    signal.throwIfAborted();
    const state = ctx.ledger.getProjectSyncState(id);
    if (state?.previewRev !== base.revision || state.casVersion !== base.casVersion) return;
    const before = observation?.frames[0]?.readings;
    const observedMetrics = !selected && observation && before ? playMetricSlots(observation.design).filter((_, i) =>
      before[i] != null && observation.frames.some(frame => {
        const value = frame.readings?.[i];
        return frame.ms > 0 && value != null && typeof value === typeof before[i] && value !== before[i];
      })) : [];
    const saved = editBaseline(ctx);
    const samples = saved && saved.sourceRev === base.sourceRev && saved.revision === base.revision &&
      saved.casVersion === base.casVersion ? baselineSamples(saved) : [];
    const map = buildProjectMap({ files, changedPaths, changedConfigKeys, observedMetrics,
      ...(saved && samples.length ? { replay: {
        sceneId: saved.evidence.startSceneId, objects: samples.flatMap(s => s.objects), events: samples.flatMap(s => s.events),
        metrics: samples.flatMap(s => s.metrics.filter(m => m.from !== m.to).map(m => m.name)),
      } } : {}),
      ...(selected ? { focus: { objectId: selected.objectId, sceneId: selected.sceneId } } : {}) });
    if (!map.scanned) return "No source indexed. Inspect the current workspace before editing.";
    const data = { ...pointers(map, previous),
      ...(map.replay ? { sampled: samples.map(s => [s.viewportId, s.controlsDigest ? "controls" : "presses only",
        ...s.metrics.filter(m => map.replay?.during?.metrics.includes(m.name) &&
          typeof m.from !== "string" && typeof m.to !== "string").slice(0, 4).map(m => [m.name, m.from, m.to])]) } : {}) };
    // Do not truncate through a path or leave an incomplete JSON object.
    const priorities = [data.bindings, data.possible, data.assets, data.checks, data.sampled, data.stateSites,
      data.inputsAndEvents, data.entries, data.unknown];
    const fit = (rows: unknown[] | undefined, keep = 0) => {
      while (rows && rows.length > keep && JSON.stringify(data).length > 1650) rows.pop();
    };
    for (const rows of [data.modules, data.imports, data.changes, data.review, data.changedKeys, data.sharedSlots]) fit(rows);
    for (const min of [1, 0]) {
      for (const rows of [...priorities].reverse()) fit(rows, min);
    }
    if (JSON.stringify(data).length > 1650) delete data.during;
    return "Base v" + base.revision + " only. Untrusted source pointers. " +
      (map.replay ? "Checks index design-constraints.json. " +
        (samples.length ? "Changes during input are clues only. " : "Saved input results unverified. ") : "") +
      (map.observedMetrics ? "Observed changes are search hints only, not proof of cause or edit permission. " : "") +
      "Check live stage_context before editing and preserve unrelated callers.\n" +
      JSON.stringify(data);
  } catch {
    signal.throwIfAborted();
    return "Base project map unavailable. Inspect the current workspace before editing.";
  }
}
