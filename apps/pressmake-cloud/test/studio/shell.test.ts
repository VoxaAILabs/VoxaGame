import { expect, it } from "vitest";
import { createTestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import { renderShell, shellLocale, shellScript } from "../../src/web/shell.js";
const base = "https://play.bigsmart.cc";
it("chooses one language and renders exactly one active destination without a cached balance", () => {
  const headers = { "accept-language": "en;q=0.4,zh-Hans;q=0.9" };
  expect(shellLocale(new Request(base, { headers }))).toBe("zh-CN");
  expect(shellLocale(new Request(base, { headers: { ...headers, cookie: "vg_lang=en-US" } }))).toBe("en-US");
  expect(shellLocale(new Request(base + "?lang=zh", { headers: { cookie: "vg_lang=en-US" } }))).toBe("zh-CN");
  for (const page of ["play", "community", "create"] as const) {
    const bar = renderShell(page, "zh-CN");
    expect(bar.match(/aria-current="page"/g)).toHaveLength(1);
    expect(bar).toMatch(/href="\/" data-label="1"[^>]*>\p{Script=Han}+/u);
    expect(bar).toContain('<span class="vg-balance"></span>');
  }
  expect(shellScript).toContain("SameSite=Lax; Secure");
  expect(() => new Function(shellScript)).not.toThrow();
});
it("keeps preview, private project and immutable public cover paths separate", async () => {
  const h = createTestCloudHarness();
  try {
    Object.assign(h.env, { STUDIO_ENABLED: "1", PLAY_FEED_ENABLED: "1" });
    await h.env.GAMES_BUCKET.put("studio/portal/index.html", '<html><body><main id="app"></main></body></html>');
    for (const path of ["/create", "/create/project_42", "/"]) {
      const html = await (await h.fetch(base + path + "?lang=zh")).text();
      expect(html.match(/<header class="vg-nav"/g)).toHaveLength(1);
      expect(html).toContain('lang="zh-CN"');
    }
    for (const path of [
      "/create/preview",
      "/create/a%2Fb",
      "/create/preview/mount_1/1",
      "/play/mount/pixel0000001",
      "/auth/desktop",
    ]) {
      expect(await (await h.fetch(base + path)).text()).not.toContain("vg-nav");
    }
    const relay = await h.fetch(base + "/create/preview-relay.js");
    expect(relay.headers.get("content-type")).toContain("javascript");
    const key = "a".repeat(64) + ".webp";
    await h.env.GAMES_BUCKET.put("studio/portal/template-covers/" + key, "private");
    expect((await h.fetch(base + "/studio-assets/covers/" + key)).status).toBe(404);
    expect((await h.fetch(base + "/play?lang=zh")).status).not.toBe(400);
    expect((await h.fetch(base + "/play?lang=zh&unknown=1")).status).toBe(400);
  } finally {
    h.close();
  }
});
