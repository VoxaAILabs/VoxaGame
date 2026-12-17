#!/usr/bin/env node
// Build @pressmake/cloud-contract first. This release check only reads health.
import { parseArgs } from "node:util";
import { CLOUD_LIMITS } from "../packages/cloud-contract/dist/index.js";

const fields = ["maxTotalBytes", "maxSingleFileBytes", "maxFilesPerRelease", "maxCoverBytes"];

try {
  const { values } = parseArgs({ options: { url: { type: "string" } } });
  const url = new URL(values.url ?? "https://play.bigsmart.cc/api/v1/health");
  if (url.pathname === "/") url.pathname = "/api/v1/health";
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Expected an HTTP(S) health URL without credentials");
  }
  const response = await fetch(url, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json", "cache-control": "no-cache" },
  });
  if (!response.ok) throw new Error(`Health returned HTTP ${response.status}`);
  const payload = await response.json();
  if (payload?.ok !== true || !payload.data?.limits) throw new Error("Missing health limits");
  for (const field of fields) {
    const remote = payload.data.limits[field];
    const local = CLOUD_LIMITS[field];
    const matches = Number.isSafeInteger(remote) && remote === local;
    console.log(`${matches ? "OK" : "MISMATCH"} ${field} desktop=${local} cloud=${Number.isSafeInteger(remote) ? remote : "invalid"}`);
    if (!matches) process.exitCode = 1;
  }
} catch (err) {
  console.error("Cloud publish preflight failed", err.message);
  process.exitCode = 1;
}
