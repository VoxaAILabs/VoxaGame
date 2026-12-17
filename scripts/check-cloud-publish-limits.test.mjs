import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLOUD_LIMITS } from "../packages/cloud-contract/dist/index.js";

test("checks every built contract limit against health using only GET", async t => {
  let limits = CLOUD_LIMITS;
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.url, "/api/v1/health");
    res.end(JSON.stringify({ ok: true, data: { limits } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/api/v1/health`;
  const script = fileURLToPath(new URL("./check-cloud-publish-limits.mjs", import.meta.url));
  const run = () => promisify(execFile)(process.execPath, [script, "--url", endpoint]);
  assert.match((await run()).stdout, /OK maxTotalBytes/);
  for (const field of ["maxTotalBytes", "maxSingleFileBytes", "maxFilesPerRelease", "maxCoverBytes"]) {
    limits = { ...CLOUD_LIMITS, [field]: CLOUD_LIMITS[field] - 1 };
    await assert.rejects(run(), err => err.code === 1 && err.stdout.includes("MISMATCH " + field));
  }
  limits = {};
  await assert.rejects(run(), err => err.code === 1 && err.stdout.includes("cloud=invalid"));
});
