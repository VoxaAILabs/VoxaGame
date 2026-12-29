import { expect, it } from "vitest";
import { createTestCloudHarness } from "../../src/test-harness/in-memory-bindings.js";
import { renderShell, shellCss, shellLocale, shellScript } from "../../src/web/shell.js";
import { seed } from "../play/seed.js";
const base = "https://play.bigsmart.cc";
it("paints a dark shell before hydration and only lightens the canvas and avatars on explicit selection", () => {
  expect(shellCss + shellScript).not.toMatch(/prefers-color-scheme/i);
  expect(shellCss).toMatch(/:root\{[^}]*color-scheme:dark;[^}]*background:var\(--vg-bg\)[^}]*--vg-bg:#0D0E11/i);
  expect(shellCss).toMatch(/:root\[data-theme="light"\]\{[^}]*color-scheme:light;[^}]*--vg-bg:#f5f6f8/i);
  expect(shellCss).toContain(':root[data-theme="light"] .vg-nav .vg-avatar{background:#0001}');
  expect(shellCss).toContain(':root[data-theme="light"] .vg-nav[data-compact] .vg-avatar{background:radial-gradient');
});

it("keeps a browser's language across public navigation and honors explicit choices", () => {
  const headers = { "accept-language": "en;q=0.4,zh-Hans;q=0.9" };
  for (const path of ["/p/my-game", "/g/game-id"]) {
    expect(shellLocale(new Request(base + path, { headers }))).toBe("en-US");
    expect(shellLocale(new Request(base + path, { headers: { ...headers, cookie: "vg_lang=zh-CN" } }))).toBe("zh-CN");
    expect(shellLocale(new Request(base + path + "?lang=en", { headers: { cookie: "vg_lang=zh-CN" } }))).toBe("en-US");
    expect(shellLocale(new Request(base + path + "?lang=zh", { headers: { cookie: "vg_lang=en-US" } }))).toBe("zh-CN");
  }
  for (const path of ["/", "/play", "/create"]) {
    expect(shellLocale(new Request(base + path, { headers }))).toBe("zh-CN");
    expect(shellLocale(new Request(base + path))).toBe("en-US");
    expect(shellLocale(new Request(base + path, { headers: { "accept-language": "zh;q=0,en;q=.5" } }))).toBe("en-US");
  }
  expect(shellLocale(new Request(base, { headers: { ...headers, cookie: "vg_lang=zh-CN" } }))).toBe("zh-CN");
  expect(shellLocale(new Request(base, { headers: { ...headers, cookie: "vg_lang=en-US" } }))).toBe("en-US");
  expect(shellLocale(new Request(base + "?lang=zh", { headers: { cookie: "vg_lang=en-US" } }))).toBe("zh-CN");
  expect(shellLocale(new Request(base + "?lang=en", { headers: { cookie: "vg_lang=zh-CN" } }))).toBe("en-US");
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
    for (const path of ["/create", "/create/project_42"]) {
      const html = async (suffix: string, cookie = "") => (await h.fetch(base + path + suffix, {
        headers: { "accept-language": "en-US,en;q=0.9", cookie },
      })).text();
      expect(await html("")).toContain('<html lang="en-US">');
      expect(await html("")).toContain('lang="en-US" data-active="create"');
      expect(await html("", "vg_lang=zh-CN")).toContain('lang="zh-CN" data-active="create"');
      expect(await html("", "vg_lang=en-US")).toContain('<html lang="en-US">');
      expect(await html("?lang=zh", "vg_lang=en-US")).toContain('<html lang="zh-CN">');
    }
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

it("loads shared navigation styles before the body and keeps gallery translation off other routes", async () => {
  const h = createTestCloudHarness();
  try {
    Object.assign(h.env, { STUDIO_ENABLED: "1", PLAY_FEED_ENABLED: "1" });
    const { id } = await seed(h, 1);
    await h.bucket.put("studio/portal/index.html", '<html><head></head><body><main id="app"></main></body></html>');
    for (const path of ["/", "/play", "/create", "/create/project_42"]) {
      const page = await h.fetch(base + path + "?lang=en");
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-store");
      expect(page.headers.get("content-security-policy")).toContain("style-src 'self'");
      const html = await page.text();
      expect(html.split("</head>")[0]).toContain('<link rel="stylesheet" href="/assets/vg-shell-v2.css">');
      expect(html).not.toContain(".vg-nav{");
      expect(html.includes("/assets/gallery-en-v1.js")).toBe(path === "/");
    }
    expect(await (await h.fetch(base + "/?lang=zh")).text()).not.toContain("/assets/gallery-en-v1.js");
    const defaultHomeHtml = await (await h.fetch(base + "/")).text();
    const localizedHtml = await (await h.fetch(base + "/", { headers: { "accept-language": "zh-CN,zh;q=0.9" } })).text();
    expect(localizedHtml).toContain('<html lang="zh-CN">');
    expect(localizedHtml).not.toContain("/assets/gallery-en-v1.js");
    expect(defaultHomeHtml).toContain('<html lang="en-US">');
    expect(defaultHomeHtml).toContain("<title>VoxaGame — Community</title>");
    expect(defaultHomeHtml).not.toContain("社区画廊");
    expect(defaultHomeHtml).not.toContain("搜索作品或创作者");
    expect(await (await h.fetch(base + "/g/" + id + "?embed=1")).text()).not.toContain('rel="stylesheet"');
    const client = await (await h.fetch(base + "/assets/portal-client.js?v=5")).text();
    expect(client).not.toContain("Search games or creators");
    for (const [path, type, token] of [
      ["/assets/vg-shell-v2.css", "text/css", ".vg-nav{"],
      ["/assets/portal-play-v1.css?v=2", "text/css", ".pm-cinema-stage"],
      ["/assets/gallery-en-v1.js", "text/javascript", "Search games or creators"],
      ["/assets/embed-locale-v1.js", "text/javascript", "pressmake:set-locale"],
    ] as const) {
      const response = await h.fetch(base + path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type + "; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.text()).toContain(token);
      const head = await h.fetch(base + path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(response.headers));
      expect(await head.text()).toBe("");
      expect((await h.fetch(base + path, { method: "POST" })).status).toBe(405);
    }
  } finally {
    h.close();
  }
});
