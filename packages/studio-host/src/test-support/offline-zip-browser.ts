import { createServer } from "node:http";
import path from "node:path";
import { chromiumPlatformArgs, resolveChromiumBinary } from "@pressmake/playtest";
import { chromium, type Page } from "playwright-core";
import { sha256Hex } from "@pressmake/protocol/node";
import { extractZipEntries } from "../zip-export.js";

/** Serve only the extracted archive on a nested mount. Record the bytes returned to Chromium. */
export async function playOfflineZip(zip: Buffer, play: (page: Page) => Promise<void>) {
  const entries = extractZipEntries(zip);
  const prefix = "/games/offline/";
  const requests: Array<{ file: string; status: number; hash?: string }> = [];
  const mime: Record<string, string> = {
    ".html": "text/html", ".mjs": "text/javascript", ".js": "text/javascript", ".css": "text/css",
    ".png": "image/png", ".webp": "image/webp", ".json": "application/json", ".wasm": "application/wasm",
  };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url!, "http://localhost").pathname;
    const file = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || "index.html" : "";
    const bytes = entries.get(file);
    requests.push({ file, status: bytes ? 200 : 404, ...(bytes && { hash: sha256Hex(bytes) }) });
    res.writeHead(bytes ? 200 : 404, { "Content-Type": mime[path.extname(file)] ?? "application/octet-stream" });
    res.end(bytes);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected loopback port");
    const origin = "http://127.0.0.1:" + address.port;
    const { executablePath } = await resolveChromiumBinary();
    const browser = await chromium.launch({ headless: true, chromiumSandbox: true, args: chromiumPlatformArgs(), ...(executablePath && { executablePath }) });
    try {
      const page = await browser.newPage();
      await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
      await page.goto(origin + prefix);
      await play(page);
      return requests;
    } finally { await browser.close(); }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
