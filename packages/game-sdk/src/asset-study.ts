import type { StageNormalizedRect } from "./stage-bridge.js";

export interface AssetSample {
  readonly objectId: string;
  readonly visible?: boolean;
  readonly screenBounds?: StageNormalizedRect;
}

function clipped(rect: StageNormalizedRect | undefined) {
  if (!rect) return;
  const x = Math.max(0, rect.x), y = Math.max(0, rect.y);
  const w = Math.min(1, rect.x + rect.w) - x, h = Math.min(1, rect.y + rect.h) - y;
  if (w > 0 && h > 0 && Number.isFinite(rect.w + rect.h)) return { x, y, w, h };
}

/**
 * Advisory shot study for an authored set of stable editable object IDs. One
 * sample per observed simulation tick, including empty frames. Area is the
 * clipped projection, not proof of visible pixels or of gameplay success.
 */
export function createAssetStudy() {
  interface Entry {
    objectId: string;
    frames: number;
    total: number;
    peak: number;
    peakTick?: number;
    bounds?: StageNormalizedRect;
    interactions: number;
    contacts: number;
  }
  const data = new Map<string, Entry>();
  let lastTick = -1, samples = 0;
  function entry(id: string) {
    let row = data.get(id);
    if (!row) {
      row = { objectId: id, frames: 0, total: 0, peak: 0, interactions: 0, contacts: 0 };
      data.set(id, row);
    }
    return row;
  }
  function reset() { data.clear(); lastTick = -1; samples = 0; }
  function sample(tick: number, objects: readonly AssetSample[]) {
    if (!Number.isSafeInteger(tick) || tick <= lastTick) return;
    lastTick = tick;
    samples++;
    const seen = new Set<string>();
    for (const object of objects) {
      const id = object.objectId;
      if (!id || object.visible === false || seen.has(id)) continue;
      const bounds = clipped(object.screenBounds);
      if (!bounds) continue;
      seen.add(id);
      const row = entry(id), area = bounds.w * bounds.h;
      row.frames++;
      row.total += area;
      if (area > row.peak) {
        row.peak = area;
        row.peakTick = tick;
        row.bounds = bounds;
      }
    }
  }
  function mark(id: string, kind: "interaction" | "contact") {
    if (kind === "contact") entry(id).contacts++;
    else entry(id).interactions++;
  }
  function rank(selectedId?: string) {
    const items = [...data.values()];
    if (selectedId && !data.has(selectedId)) {
      items.push({ objectId: selectedId, frames: 0, total: 0, peak: 0, interactions: 0, contacts: 0 });
    }
    return items.map(({ total, ...item }) => {
      const mean = total / Math.max(1, samples);
      const frequency = item.frames / Math.max(1, samples);
      // Average area already includes off-camera frames. Saturation prevents a
      // high-frequency interaction stream from drowning out the rest of the shot.
      const priority = Math.sqrt(mean) + frequency * item.peak +
        item.interactions / (1 + item.interactions) + item.contacts / (1 + item.contacts);
      return { ...item, selected: item.objectId === selectedId, samples, frequency, mean, priority };
    }).sort((a, b) => Number(b.selected) - Number(a.selected) || b.priority - a.priority);
  }
  return { sample, mark, rank, reset };
}
