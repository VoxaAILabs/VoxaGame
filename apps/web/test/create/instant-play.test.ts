import { expect, it } from "vitest";
import { readSample, sampleFor, sampleLink, suggestedEdit, savePick, savedPick } from "../../src/create/instant/catalog.js";
import { bindControls } from "../../src/create/instant/controls.js";

it("keeps jump and upward dash distinct while Space still paddles in the boat", () => {
  const win = new EventTarget();
  const area = {
    ownerDocument: {
      defaultView: win,
      createElement: () => Object.assign(new EventTarget(), { dataset: {}, setAttribute() {} }),
    },
    appendChild() {},
  } as unknown as HTMLElement;
  const press = (code: string) => win.dispatchEvent(Object.assign(new Event("keydown"), { code }));
  for (const id of ["pixel-dash", "reedlight-post"]) {
    const sample = sampleFor(id, "en-US")!;
    const session = new AbortController();
    const controls = bindControls(area, sample, session.signal, () => {}, () => {});
    press("Space");
    press("ShiftLeft");
    expect(controls.read()).toMatchObject(id === "pixel-dash"
      ? { jump: true, dash: true, up: false }
      : { up: true, jump: false, dash: false });
    controls.clear();
    press("ArrowUp");
    expect(controls.read()).toMatchObject({ up: true, jump: id === "pixel-dash" });
    session.abort();
  }
});

const url = (query: string) => new URL(query, "https://play.bigsmart.cc");
it.each(["pixel-dash", "reedlight-post"])("shares exactly the public %s setup, with storage optional", id => {
  const sample = sampleFor(id, "zh-CN")!;
  const high = sample.options.at(-1)!;
  const link = url(sampleLink(sample, high.value));
  expect(readSample(link, "zh-CN")).toMatchObject({ shared: true, value: high.value, sample: { id } });
  expect([...link.searchParams.keys()].sort()).toEqual(["feel", "lang", "play", "v"]);
  const blocked = { get localStorage() { throw Error("unavailable"); } } as unknown as Window;
  expect(savePick(blocked, sample, high.value)).toBe(false);
  expect(savedPick(blocked, sample)).toBeUndefined();
  const storage = new Map<string, string>();
  const win = { localStorage: { setItem: storage.set.bind(storage), getItem: storage.get.bind(storage) } } as unknown as Window;
  expect(savePick(win, sample, high.value)).toBe(true);
  expect(savedPick(win, sample)).toEqual(high);
  expect(savePick(win, sample, -42)).toBe(false);
  expect(savedPick(win, { ...sample, version: "next" })).toBeUndefined();
  link.searchParams.set("v", "stale");
  expect(readSample(link, "zh-CN")).toMatchObject({ shared: false, invalid: true, value: sample.initial });
});
it("never treats a private project, arbitrary value, prompt or remix as a local play request", () => {
  const sample = sampleFor("pixel-dash", "en-US")!;
  const link = sampleLink(sample, 600);
  for (const tail of ["&remix=release00001", "&template=pixel-dash", "&prompt=x", "&play=reedlight-post"]) {
    expect(readSample(url(link + tail), "en-US")).toBeNull();
  }
  expect(readSample(url(link.replace("/create", "/create/my_project")), "en-US")).toBeNull();
  expect(readSample(url(link.replace("600", "601")), "en-US")?.invalid).toBe(true);
  expect(readSample(url(link + "&feel=600"), "en-US")?.invalid).toBe(true);
  const edit = link.replace("play=", "template=");
  expect(suggestedEdit(url(edit), "en-US")).toContain("600 px/s");
  for (const variant of [edit + "&prompt=mine", edit + "&remix=release00001", edit.replace("600", "0")]) {
    expect(suggestedEdit(url(variant), "en-US")).toBeNull();
  }
});
