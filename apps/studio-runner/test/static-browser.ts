import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { mkdtemp, rm, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hashWithPepper, sha256Hex } from "../../pressmake-cloud/src/auth/pkce.js";
import { chromium, devices } from "playwright-core";
import { expect } from "vitest";
import { portal, type harness } from "../../pressmake-cloud/test/studio/harness.js";

export async function auditStatic(h: Awaited<ReturnType<typeof harness>>, output: string) {
  const dir = new URL("../../web/dist/studio-assets/", import.meta.url);
  for (const name of await readdir(dir)) {
    await h.bucket.put("studio/portal/studio-assets/" + name, await readFile(new URL(name, dir)));
  }
  await mkdir(output, {recursive: true});
  // Use loopback HTTPS so Chromium sends its actual Fetch Metadata headers,
  // the host-only session cookie and cross-site iframe navigation.
  const cert = await mkdtemp(join(tmpdir(), "voxa-audit-"));
  execFileSync("openssl", ["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost",
    "-keyout","key","-out","cert"], {cwd:cert,stdio:"ignore"});
  let requests: string[] = [], errors: string[] = [];
  const server = createServer({key:await readFile(join(cert,"key")),cert:await readFile(join(cert,"cert"))},
    async (req,res) => {
      const body = [];
      for await (const bytes of req) body.push(bytes);
      const url = new URL(req.url!, "https://" + req.headers.host);
      requests.push(url.hostname + url.pathname);
      const response = await h.fetch(url.href, {method:req.method, headers:req.headers as Record<string,string>,
        ...(body.length ? {body:Buffer.concat(body)} : {})});
      if (!response.ok) errors.push(response.status + " " + url.pathname);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
  await rm(cert, {recursive:true,force:true});
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const port = (server.address() as {port:number}).port;
  const browser = await chromium.launch({headless:true, chromiumSandbox:true, channel:"chrome",
    args:["--no-proxy-server", "--host-resolver-rules=MAP * 127.0.0.1:" + port]});
  const audit = [];
  try {
    for (const mobile of [true, false]) {
      const viewport = mobile ? {width:390, height:844} : {width:1280,height:720};
      const context = await browser.newContext({viewport, ignoreHTTPSErrors:true, locale:"zh-CN", isMobile:mobile, hasTouch:mobile,
        ...(mobile ? {userAgent: devices["Pixel 7"]!.userAgent} : {})});
      errors = []; requests = [];
      const name = mobile ? "mobileAudit" : "desktopAudit";
      const db = h.db.sqlite;
      db.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES(?,?,?,'now','now')").run(name,name,name);
      db.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
        VALUES (?,?,'web','2099-01-01T00:00:00Z','now','now')`).run(await sha256Hex(name),name);
      const viewer = await hashWithPepper(h.env.SECRET_HASH_PEPPER!, "trial_viewer",name);
      for (let i=0;i<9;i++) db.prepare("INSERT INTO trial_credits VALUES(?,?,?,0)").run(viewer,"seen"+i,h.clock.now().toISOString());
      await context.addCookies([{url:portal, name:"__Host-pm_play", value:name, secure:true, sameSite:"Strict"},
        {url:portal,name:"__Host-pm_session",value:name,secure:true,sameSite:"Lax"}]);
      context.setDefaultTimeout(7000);
      context.on("page", p => {
        p.on("pageerror", e => errors.push(e.message));
        p.on("console", m => { if (m.type() === "error" || /content security policy/i.test(m.text())) errors.push(m.text()); });
      });
      await context.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", e => console.error("CSP", e.violatedDirective));
      });
      const page = await context.newPage();
      try {
        await page.goto(portal + "/play");
        const play = page.locator('.voxa-play-shell[data-experimental="true"] [data-action="play"]');
        await play.waitFor();
        await page.locator(".voxa-play-poster-img").evaluate((img: HTMLImageElement) => img.decode());
        expect(await page.locator("iframe").count()).toBe(0);
        expect(requests.some(path => /\/mount\/|\/runtime\/|\/manifest|\.ugc\.example/.test(path))).toBe(false);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
        await page.screenshot({path:join(output, mobile ? "play-mobile-poster-card.png" : "play-desktop-poster-card.png")});
        {
          const [popup] = await Promise.all([context.waitForEvent("page"), play.click()]);
          await popup.waitForLoadState("domcontentloaded");
          expect(await popup.evaluate(() => window.opener)).toBeNull();
          if (errors.length) throw Error(errors.join());
          await popup.frameLocator("iframe").locator("canvas").first().waitFor();
          await popup.waitForLoadState("networkidle");
          expect(await popup.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
          expect(await popup.locator("header").evaluate(el=>getComputedStyle(el).borderBottom))
            .toBe("1px solid rgba(255, 255, 255, 0.08)");
          expect(await popup.locator("[data-open-report]").evaluate(el=>getComputedStyle(el).backgroundColor))
            .toBe("rgba(0, 0, 0, 0)");
          await popup.screenshot({path:join(output,"play-"+(mobile?"mobile":"desktop")+"-standalone-launch-v2.png")});
          // The external Turnstile widget is outside this loopback-only launch audit.
          expect(await popup.locator("[data-open-report]").isVisible()).toBe(true);
          await popup.locator("#exit").click();
          expect(await page.locator("iframe").count()).toBe(0);
        }
        audit.push({viewport, requests, errors, chrome:browser.version(), posterFrames:0, overflow:0});
        expect(errors).toEqual([]);
      } finally {
        if (errors.length) console.log({errors, requests});
        await context.close();
      }
    }
    await writeFile(join(output, "audit.json"), JSON.stringify(audit, null, 2));
  } finally { await browser.close(); server.close(); }
}
