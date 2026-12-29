import { describe, expect, it, vi } from "vitest";
import { createManagedLifecycleResources } from "./disposal.js";
import { createProgressiveResourceSlot } from "./progressive-resource.js";

function asset(name: string) {
  return { name, dispose: vi.fn() };
}
type Asset = ReturnType<typeof asset>;

function load() {
  let resolve!: (value: Asset) => void;
  let reject!: () => void;
  const promise = new Promise<Asset>((yes, no) => { resolve = yes; reject = no; });
  const loader = vi.fn((_signal: AbortSignal) => promise);
  return { resolve, reject, loader };
}

function setup() {
  const resources = createManagedLifecycleResources();
  const prepare = vi.fn((_value: Asset) => {});
  const swap = vi.fn((_value: Asset, _previous: Asset | null) => {});
  const slot = createProgressiveResourceSlot<Asset>(resources, {
    prepare, swap, release: value => value.dispose(),
  });
  return { resources, prepare, swap, slot };
}

describe("mount-owned progressive resource", () => {
  it.each(["ABC", "ACB", "BAC", "BCA", "CAB", "CBA"])("keeps only C for %s, including interleaved rejection", async order => {
    for (const rejected of ["", "B", "C"]) {
      const { slot, swap, resources } = setup();
      const base = asset("base");
      await slot.request(async () => base);
      const jobs = new Map([..."ABC"].map(name => {
        const job = load();
        return [name, { ...job, value: asset(name), done: slot.request(job.loader) }] as const;
      }));
      let winner = base;
      for (const name of order) {
        const job = jobs.get(name)!;
        expect(job.loader.mock.calls[0]![0].aborted).toBe(name !== "C");
        if (name === rejected) job.reject();
        else job.resolve(job.value);
        await job.done;
        if (name === "C" && name !== rejected) winner = job.value;
        expect(slot.active).toBe(winner);
        expect(winner.dispose).not.toHaveBeenCalled();
      }
      expect(swap.mock.calls.map(([value]) => value.name)).toEqual(rejected === "C" ? ["base"] : ["base", "C"]);
      resources.disposeAll();
      slot.dispose();
      expect(slot.active).toBeNull();
      expect(base.dispose).toHaveBeenCalledTimes(1);
      for (const [name, job] of jobs) expect(job.value.dispose).toHaveBeenCalledTimes(name === rejected ? 0 : 1);
    }
  });

  it("stages only the latest frame and protects staged, active and retired aliases", async () => {
    const { slot, prepare, swap } = setup();
    const first = asset("first"), staged = asset("staged"), last = asset("last");
    await slot.request(async () => first);
    slot.setPaused(true);
    await slot.request(async () => staged);
    const late = load();
    const pending = slot.request(late.loader);
    await slot.request(async () => last);
    late.resolve(last);
    await pending;
    expect(staged.dispose).toHaveBeenCalledTimes(1);
    expect(slot.active).toBe(first);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(swap).toHaveBeenCalledTimes(1);
    slot.setPaused(false);
    slot.setPaused(false);
    await slot.request(async () => last);
    await slot.request(async () => first);
    expect(slot.active).toBe(last);
    expect(last.dispose).not.toHaveBeenCalled();
    expect(swap.mock.calls).toEqual([[first, null], [last, first]]);
    slot.dispose();
    for (const item of [first, staged, last]) expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it("preserves the old binding across load, prepare and swap failures", async () => {
    const { slot, prepare, swap } = setup();
    const a = asset("a"), b = asset("b"), c = asset("c");
    await slot.request(async () => a);
    await slot.request(() => { throw Error("loader"); });
    prepare.mockImplementationOnce(() => { throw Error("prepare"); });
    await slot.request(async () => b);
    swap.mockImplementationOnce(() => { throw Error("swap"); });
    await slot.request(async () => c);
    expect(slot.active).toBe(a);
    expect(a.dispose).not.toHaveBeenCalled();
    for (const item of [b, c]) expect(item.dispose).toHaveBeenCalledTimes(1);
    slot.dispose();
  });

  it("does not repeat preparation when a prepare hook pauses the mount", async () => {
    const { slot, prepare, swap } = setup();
    const value = asset("prepared");
    prepare.mockImplementation(() => slot.setPaused(true));
    await slot.request(async () => value);
    expect(swap).not.toHaveBeenCalled();
    slot.setPaused(false);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(slot.active).toBe(value);
    slot.dispose();
    expect(value.dispose).toHaveBeenCalledTimes(1);
  });

  it("survives reentry from abort, prepare, release and swap", async () => {
    const { slot, swap, prepare } = setup();
    const a = asset("a"), b = asset("b"), c = asset("c"), d = asset("d");
    const stale = load();
    const pending = slot.request(signal => {
      signal.addEventListener("abort", () => void slot.request(async () => a));
      return stale.loader(signal);
    });
    const skipped = vi.fn(async () => a);
    await slot.request(skipped);
    stale.resolve(a);
    await pending;
    expect(skipped).not.toHaveBeenCalled();
    expect(slot.active).toBe(a);
    prepare.mockImplementationOnce(() => { void slot.request(async () => c); });
    b.dispose.mockImplementationOnce(() => { void slot.request(async () => d); });
    await slot.request(async () => b);
    expect(slot.active).toBe(d);
    expect(swap.mock.calls.map(([v]) => v.name)).toEqual(["a", "d"]);
    const e = asset("e");
    swap.mockImplementationOnce(() => slot.dispose());
    await slot.request(async () => e);
    expect(slot.active).toBeNull();
    for (const item of [a, b, c, d, e]) expect(item.dispose).toHaveBeenCalledTimes(1);
  });

  it("tears down staged and in-flight loads without touching another mount", async () => {
    const { resources, slot } = setup();
    const other = setup();
    const a = asset("a"), b = asset("b"), c = asset("c");
    slot.setPaused(true);
    await slot.request(async () => a);
    const request = load();
    const second = createProgressiveResourceSlot<Asset>(resources, { swap() {}, release: v => v.dispose() });
    const done = second.request(request.loader);
    await other.slot.request(async () => c);
    resources.disposeAll();
    resources.disposeAll();
    expect(request.loader.mock.calls[0]![0].aborted).toBe(true);
    request.resolve(b);
    await done;
    slot.setPaused(false);
    await slot.request(async () => c);
    expect(slot.active).toBeNull();
    expect(other.slot.active).toBe(c);
    expect(c.dispose).not.toHaveBeenCalled();
    for (const item of [a, b]) expect(item.dispose).toHaveBeenCalledTimes(1);
    other.slot.dispose();
  });
});
