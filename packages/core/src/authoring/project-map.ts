import {
  codePath, configPath, designPath, documentPath, projectPath, safeName, safePath,
  selectMapFiles, slotsPath, type ProjectMapInput,
} from "./project-map-input.js";
import { importTargets, scanSource, type ObjectBinding, type SourceReference } from "./project-map-source.js";

type JsonObject = Record<string, unknown>;
function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}
function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}
function names(value: unknown) {
  return Array.isArray(value) ? value.filter(safeName) : [];
}

// Link code to a specific replay declaration without indexing free text, coordinates or thresholds.
function replayLinks(design: JsonObject) {
  const primary = record(design.experienceProbe);
  const rule = record(design.gameplayRule);
  const paths: readonly (readonly [string, JsonObject])[] = [
    ["experienceProbe", primary],
    ["gameplayRule", { ...record(rule.alternative), metric: rule.metric, finalState: rule.finalState }],
    ...rows(design.regressionProbes).slice(0, 16).map((p, i) => ["regressionProbes[" + i + "]", p] as const),
    ...rows(design.actionProbes).slice(0, 18).map((p, i) => ["actionProbes[" + i + "]", p] as const),
  ] as const;
  return paths.flatMap(([path, p]) => {
    const controls = new Set<string>(), metrics = new Set(names([
      record(p.metric).name, record(p.finalState).name, record(p.outcome).metric,
      record(p.contact).metric, record(p.precondition).metric, record(p.concurrent).heldMetric,
    ]));
    const gestures = new Set<string>();
    for (const view of ["desktop", "mobile", "mobile-landscape"]) for (const step of rows(p[view]).slice(0, 6)) {
      if (safeName(step.type)) gestures.add(step.type);
      const target = (value: unknown) => record(value).target;
      for (const key of names([step.code, ...names(step.codes), target(step.at), target(step.from), target(step.to),
        ...rows(step.points).map(target)])) controls.add(key);
      const waitFor = record(record(step.until).condition).metric;
      if (safeName(waitFor)) metrics.add(waitFor);
    }
    return controls.size || metrics.size || gestures.size ? [{ path, gestures: [...gestures].slice(0, 6),
      ...(path === "experienceProbe" && typeof record(design.playDirection).keep === "string"
        ? { cue: "playDirection.keep" } : {}), controls: [...controls].slice(0, 6),
      metrics: [...metrics].slice(0, 5) }] : [];
  });
}

function declarations(sources: Map<string, string>, unknown: Set<string>) {
  function read(path: string) {
    if (!sources.has(path)) return {};
    try {
      const data = JSON.parse(sources.get(path)!);
      if (record(data) === data) return record(data);
    } catch { /* Invalid project data is not a reason to block editing. */ }
    unknown.add("invalid " + path);
    return {};
  }
  const project = read(projectPath);
  const design = read(designPath);
  const config = read(configPath);
  const doc = read(documentPath);
  const objects: ObjectBinding[] = [];
  for (const entity of rows(doc.entities)) {
    const sceneId = entity.sceneId ?? "main";
    if (!safeName(entity.entityId) || !safeName(sceneId)) continue;
    objects.push({
      path: documentPath, objectId: entity.entityId, sceneId, tuningKeys: names(entity.tuningKeys),
      props: names(rows(entity.editableProps).map(p => p.key)),
      ...(safeName(entity.assetSlotId) ? { assetSlotId: entity.assetSlotId } : {}),
    });
  }
  const slots = [slotsPath, documentPath].flatMap(path => {
    const list = path === slotsPath ? read(path).slots : doc.assetSlots;
    return rows(list).flatMap(s => safeName(s.slotId) && typeof s.adoptedPath === "string" &&
      s.adoptedPath.startsWith("assets/") && safePath(s.adoptedPath)
      ? [{ path, slotId: s.slotId, adoptedPath: s.adoptedPath }] : []);
  });
  const probeNames = (p: JsonObject) => [record(p.metric).name, record(p.finalState).name];
  const metrics = [...new Set(names([
    ...probeNames(record(design.experienceProbe)), ...probeNames(record(design.gameplayRule)),
    ...rows(design.actionProbes).map(p => record(p.outcome).metric),
    ...rows(design.regressionProbes).flatMap(probeNames),
  ]))];
  const specs = names(rows(config.specs).map(s => s.key));
  const values = names(Object.keys(record(config.values)));
  return { project, objects, slots, metrics, specs, values, replays: replayLinks(design),
    locks: names(rows(design.lockedRules).map(rule => rule.id)),
    gameplayRule: !!design.gameplayRule, camera: safeName(doc.cameraEntityId) ? doc.cameraEntityId : undefined };
}

interface Edge { from: string; line: number; to: string; ambiguous?: true }
type Module = ReturnType<typeof scanSource>;

function topology(sources: Map<string, string>, available: Set<string>, modules: Module[], project: JsonObject,
  explicit: string | undefined, unknown: Set<string>) {
  const edges: Edge[] = [];
  const incoming = new Map<string, Set<string>>();
  for (const mod of modules) {
    if (mod.dynamic) unknown.add("computed imports");
    if (mod.partial) unknown.add("token limit");
    for (const { specifier, line } of mod.imports) {
      if (edges.length >= 2048) { unknown.add("dependency limit"); break; }
      const targets = importTargets(mod.path, specifier, available);
      if (!targets.length) unknown.add("unresolved local import at " + mod.path + ":" + line);
      if (targets.length > 1) unknown.add("ambiguous import at " + mod.path + ":" + line);
      for (const to of targets) {
        edges.push({ from: mod.path, to, line, ...(targets.length > 1 ? { ambiguous: true } : {}) });
        const refs = incoming.get(to) ?? new Set();
        incoming.set(to, refs.add(mod.path));
      }
    }
  }
  const entries: { path: string; evidence: string }[] = [];
  const add = (path: unknown, evidence: string) => {
    if (typeof path !== "string" || !sources.has(path) || !codePath(path)) unknown.add("unresolved entry");
    else if (!entries.some(e => e.path === path)) entries.push({ path, evidence });
  };
  if (explicit !== undefined) add(explicit, "host");
  else if (sources.has(projectPath)) {
    add(project.entry, projectPath);
    for (const path of Object.values(record(project.workers))) add(path, "worker");
  } else if (sources.has("project.godot")) {
    add(/^\s*run\/main_scene\s*=\s*"res:\/\/([^"\r\n]+)"/m.exec(sources.get("project.godot")!)?.[1], "project.godot");
  } else if (sources.has("src/main.ts")) add("src/main.ts", "browser default");
  if (!entries.length) {
    unknown.add("active entry");
    for (const mod of modules) if (!incoming.has(mod.path)) add(mod.path, "possible root");
    if (!entries.length && modules.length) add(modules[0]!.path, "possible cycle member");
  }
  return { entries, edges, incoming };
}

// Return a bounded projection. All temporary tokens, strings and maps die with this call.
// A matching spelling can be a type, a dead branch or an unrelated object in another scope.
export function buildProjectMap(input: ProjectMapInput) {
  const unknown = new Set<string>();
  const take = <T>(items: T[], limit: number) => {
    if (items.length > limit) unknown.add("partial results");
    return items.slice(0, limit);
  };
  const { sources, paths, inventory, snapshot } = selectMapFiles(input);
  if (paths.length !== sources.size) unknown.add("unread or duplicate files");
  const meta = declarations(sources, unknown);
  const settings = new Set([...meta.specs, ...meta.values]);
  const modules = [...sources].filter(([path]) => codePath(path)).map(([path, text]) => scanSource(path, text, settings));
  const { entries, edges, incoming } = topology(sources, inventory, modules, meta.project, input.entry, unknown);
  const changed = [...new Set(input.changedPaths?.filter(p => safePath(p) && (codePath(p) ||
    [configPath, documentPath, slotsPath, designPath, projectPath, "project.godot"].includes(p))))];
  const f = input.focus ?? {};
  const focused = Object.keys(f).length > 0;
  const invalid = Object.entries(f).some(([k, v]) => k === "path" ? !safePath(v) : !safeName(v));
  if (invalid) unknown.add("unsafe focus");
  const focus = invalid ? {} : f;
  const all = [...meta.objects, ...modules.flatMap(m => m.objects)];
  const exact = all.filter(b => b.objectId === focus.objectId);
  const selected = exact.filter(b => !focus.sceneId || !b.sceneId || b.sceneId === focus.sceneId);
  const mismatch = exact.length > 0 && !selected.length;
  if (exact.length > selected.length) unknown.add("same ID in another scene");
  if (focus.objectId && !selected.length) unknown.add("object binding missing or scene mismatch");
  if (focus.objectId && selected.some(s => !s.sceneId)) unknown.add("unverified scene");
  if (selected.length > 1) unknown.add("multiple object declarations");
  const sample = input.replay && safeName(input.replay.sceneId) && !invalid && !mismatch &&
    (!focus.sceneId || focus.sceneId === input.replay.sceneId) ? input.replay : undefined;
  const moved = [...new Set(names(sample?.objects))].slice(0, 4);
  const events = [...new Set(names(sample?.events))].slice(0, 4);
  const observedObjects = all.filter(b => moved.includes(b.objectId) && b.sceneId === sample?.sceneId);
  const leads = focused ? selected : [...observedObjects,
    ...all.filter(b => b.tuningKeys.some(k => input.changedConfigKeys?.includes(k)))];
  const bound = leads.flatMap(b => b.tuningKeys);
  const slotIds = new Set(names([focus.assetSlotId, ...leads.map(b => b.assetSlotId)]));
  if (!focused && !slotIds.size) {
    for (const slot of meta.slots.slice(0, 4)) slotIds.add(slot.slotId);
  }
  for (const slot of meta.slots) if (slot.adoptedPath === focus.path) slotIds.add(slot.slotId);
  const slots = meta.slots.filter(s => slotIds.has(s.slotId));
  const resources = new Set(slots.map(s => s.adoptedPath));
  const sharedSlots = meta.slots.filter(s => !slotIds.has(s.slotId) && resources.has(s.adoptedPath));
  const assets = new Map<string, string>();
  for (const slot of slots) {
    if (assets.has(slot.slotId) && assets.get(slot.slotId) !== slot.adoptedPath) unknown.add("conflicting slot paths");
    assets.set(slot.slotId, slot.adoptedPath);
  }
  if (slotIds.size > assets.size) unknown.add("unresolved slot");
  const recentKeys = take(names(input.changedConfigKeys).filter(key => meta.values.includes(key)), 5);
  const defaults = [...recentKeys, ...meta.specs, ...meta.values];
  const keys = take([...new Set(names([focus.configKey, ...bound, ...(!focused ? defaults : [])]))], 8);
  const sharedIds = new Set([...slotIds, ...sharedSlots.map(s => s.slotId)]);
  const matches = new Set(selected);
  const related = all.filter(b => !matches.has(b) && (
    (b.assetSlotId && sharedIds.has(b.assetSlotId)) || b.tuningKeys.some(k => keys.includes(k))));
  const bindings = focused ? [...selected, ...related] : [...new Set([...leads, ...all])];
  const observed = focused ? [] : [...new Set(names(input.observedMetrics)
    .filter(name => meta.metrics.includes(name)))].slice(0, 4);
  const metrics = take([...new Set([...observed, ...meta.metrics])], 4);
  const replayMetrics = [...new Set(names(sample?.metrics))].slice(0, 4);
  const replays = meta.replays.filter(r => !focused || selected.length ||
    [...r.controls, ...r.metrics].some(name => name === focus.event || name === focus.symbol ||
      name === focus.configKey || replayMetrics.includes(name)));
  const terms = new Set(names([focus.event, focus.symbol, ...(mismatch ? [] : [focus.objectId]), ...sharedIds, ...keys,
    ...events, ...moved, ...replayMetrics, ...replays.slice(0, 4).flatMap(r => [...r.controls, ...r.metrics]),
    ...(!focused ? metrics : []), ...selected.flatMap(b => b.props ?? []).slice(0, 4)]));
  for (const slot of slots) {
    terms.add(slot.adoptedPath);
    terms.add("./" + slot.adoptedPath);
  }

  const locations: (SourceReference & { name: string; confidence: "possible"; alsoAt?: number[] })[] = [];
  const seen = new Map<string, typeof locations[number]>();
  const reads = new Set<string>();
  const matched = new Set<string>();
  const consumers = new Set<string>();
  for (const mod of modules) mod.references(terms, (name, ref) => {
    matched.add(name);
    if (ref.evidence === "member read") reads.add(name);
    if (ref.evidence !== "declaration") consumers.add(ref.path);
    const id = [name, ref.path, ref.evidence, !!ref.peerKeys].join("/");
    const earlier = seen.get(id);
    if (earlier) {
      if (earlier.line !== ref.line) {
        const lines = earlier.alsoAt ??= [];
        if (lines.length < 5 && lines.at(-1) !== ref.line) lines.push(ref.line);
      }
    } else {
      const item = { name, ...ref, confidence: "possible" as const };
      seen.set(id, item);
      locations.push(item);
    }
  });
  // Keep the state transition even if many other modules display the same metric.
  const order = ["member write", "definition", "assignment", "member read", "literal", "declaration", "identifier"];
  const priority = new Set(focused ? names([focus.configKey, focus.event, focus.symbol, focus.assetSlotId]) :
    observed.length ? observed : recentKeys.length ? recentKeys : metrics);
  const locationRank = (item: typeof locations[number]) =>
    order.indexOf(item.evidence) - (priority.has(item.name) ? 12 : 0) -
    (item.peerKeys && !metrics.includes(item.name) && !focus.symbol && !focus.event ? 4 : 0);
  locations.sort((a, b) => locationRank(a) - locationRank(b));
  const site = (name: string, read: boolean) => {
    const hit = locations.find(l => l.name === name && (read ? l.evidence === "member read" :
      l.evidence === "member write" || l.evidence === "assignment"));
    return hit ? [[name, hit.path, hit.line, hit.evidence]] : [];
  };
  const feedback = [...new Set([...replayMetrics, ...replays.flatMap(r => r.metrics)])].slice(0, 4)
    .flatMap(name => [...site(name, false), ...site(name, true)]);
  const signals = [...new Set([...events, ...replays.flatMap(r => r.controls)])].slice(0, 6).flatMap(name => {
    const hit = locations.find(l => l.name === name && l.evidence === "literal");
    return hit ? [[name, hit.path, hit.line, hit.evidence]] : [];
  });
  const writes = new Set(locations.filter(l => l.evidence === "member write" || l.evidence === "assignment").map(l => l.name));
  // Reserve one lead per changed metric before the compact host projection.
  // A repeated spelling or a display field does not identify an edit target.
  for (const name of [...observed].reverse()) {
    const hits = locations.filter(item => item.name === name);
    const first = hits[0];
    if (!first) { unknown.add("observed metric not located"); continue; }
    if (hits.length > 1 || first.alsoAt?.length) unknown.add("multiple possible metric sites");
    if (!writes.has(name) && !reads.has(name)) unknown.add("metric write site unconfirmed");
    locations.splice(locations.indexOf(first), 1);
    locations.unshift(first);
  }
  if ([...priority].some(name => reads.has(name) && !writes.has(name))) unknown.add("read clue only, write site not found");
  const config = keys.map(key => ({
    key, spec: meta.specs.includes(key), value: meta.values.includes(key),
    consumer: reads.has(key) ? "possible" : "unknown",
  }));
  if (config.some(c => !c.spec || !c.value)) unknown.add("config declaration incomplete");
  if (config.some(c => c.consumer === "unknown")) unknown.add("config use unconfirmed");
  if (!mismatch && names([focus.event, focus.symbol, focus.objectId, focus.assetSlotId])
    .some(term => !matched.has(term))) unknown.add("no code match");
  if (focus.path && !sources.has(focus.path) && !slots.length) unknown.add("file not indexed");
  if (focused && !terms.size && !focus.path) unknown.add("no target");
  const primary = new Set<string>([
    ...(focus.path && inventory.has(focus.path) ? [focus.path] : []),
    ...selected.map(b => b.path), ...consumers,
    ...(!focused ? changed.filter(p => sources.has(p)) : []),
  ]);
  const roots = new Set(entries.map(e => e.path));
  const review = new Set<string>();
  // Reverse walk terminates even with barrels, cycles and shared dependencies.
  for (const path of primary) for (const parent of incoming.get(path) ?? []) if (!primary.has(parent)) review.add(parent);
  for (const path of review) for (const parent of incoming.get(path) ?? []) if (!primary.has(parent)) review.add(parent);
  const rank = ({ from, to }: Edge) => {
    if (primary.has(to)) return 0;
    if (primary.has(from) && codePath(to)) return 1;
    if (roots.has(from) && codePath(to)) return 2;
    if (review.has(to)) return 3;
    return 4;
  };
  const scoped = focused && primary.size > 0
    ? edges.filter(e => primary.has(e.to) || primary.has(e.from) || review.has(e.to))
    : edges;
  const dependencies = take(scoped.sort((a, b) => rank(a) - rank(b)), 12);
  const adjacent = new Set([...primary, ...dependencies.map(d => d.to), ...roots]);
  const exports = modules.filter(m => adjacent.has(m.path) && m.exports.length)
    .sort((a, b) => Number(primary.has(b.path)) - Number(primary.has(a.path)))
    .map(m => ({ path: m.path, names: m.exports.map(e => e.name + ":" + e.line) }));
  const shared = [...incoming].filter(([path, parents]) => parents.size > 1 && codePath(path) &&
    (!focused || adjacent.has(path))).map(([path, parents]) => ({ path, importers: take([...parents], 5) }));
  return {
    snapshot, scanned: sources.size, entries: take(entries, 5), recentKeys,
    ...(observed.length ? { observedMetrics: observed } : {}),
    recent: take(changed, 8).map(path => ({ path, status: sources.has(path) ? "changed" :
      paths.includes(path) ? "unread" : "absent" })),
    bindings: take(bindings, 5).map(b => ({
      ...b, tuningKeys: take(b.tuningKeys, 8), ...(b.props ? { props: take(b.props, 6) } : {}),
      confidence: b.path === documentPath ? "declared" : "possible",
      ...(matches.has(b) ? { matchesId: true } : {}),
    })),
    config, slots: take(slots, 4),
    ...(replays.length || sample ? { replay: { checks: take(replays, 5), feedback, signals,
      ...(sample ? { during: { sceneId: sample.sceneId, moved, events, metrics: replayMetrics } } : {}) } } : {}),
    preserve: { locks: take(meta.locks, 6), metrics, gameplayRule: meta.gameplayRule,
      ...(meta.camera ? { camera: meta.camera } : {}) },
    locations: take(locations, focused ? 12 : 7),
    dependencies, exports: take(exports, focused ? 3 : 6),
    review: { importers: take([...review], 8), shared: take(shared, 4),
      otherBindings: take(related.map(b => b.objectId), 6), sharedSlots: take(sharedSlots, 4) },
    unknown: take([...unknown].sort((a, b) => Number(a.includes(" at ")) - Number(b.includes(" at "))), 10),
    boundary: "Untrusted static clues. Verify usage in play. Preserve other callers and locked rules. No unique target or edit authority.",
  };
}

export type ProjectMap = ReturnType<typeof buildProjectMap>;
