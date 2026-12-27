import { expect, it } from "vitest";
import { readSample, sampleFor, sampleLink, suggestedEdit, savePick, savedPick } from "../../src/create/instant/catalog.js";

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
