// After building @pressmake/desktop... on a host with verified Blender, run
// MODEL_DELAY_MS=95500 QA_DIR=/tmp/local-3d node apps/desktop/scripts/verify-local-3d.mjs
// Only the model endpoint is a fixture. The renderer, sandboxed preload, IPC,
// utility process, isolated chat adapter, Blender and GLB reader are real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const apps = path.resolve(path.dirname(script), "../..");
const dist = path.join(apps, "desktop/dist");

if (!process.versions.electron) {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "workshop-3d-"));
  try {
    const executable = process.env.ELECTRON_EXECUTABLE_PATH || createRequire(import.meta.url)("electron");
    const child = spawnSync(executable, ["--user-data-dir=" + root, "--use-mock-keychain", script], {
      stdio: "inherit", timeout: 310_000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
        APPDATA: root, LOCALAPPDATA: root, TMPDIR: root, TMP: root, TEMP: root,
        QA_DIR: process.env.QA_DIR, MODEL_DELAY_MS: process.env.MODEL_DELAY_MS,
      },
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
} else {
  const { app, BrowserWindow, protocol, session } = await import("electron");
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  protocol.registerSchemesAsPrivileged([{ scheme: "pressmake", privileges: {
    standard: true, secure: true, supportFetchAPI: true,
  } }]);
  // Don't block Electron's ready event on top-level await.
  app.whenReady().then(() => verify(app, BrowserWindow, session)).then(() => app.exit(0), error => {
    console.error(error);
    app.exit(1);
  });
}

async function verify(app, BrowserWindow, session) {
  const { DesktopAiRuntime } = await import("../dist/main/ai-runtime.js");
  const { StudioWorkerBridge } = await import("../dist/main/worker-bridge.js");
  const { registerDesktopIpc } = await import("../dist/main/ipc.js");
  const { InMemorySecretStore } = await import("@pressmake/studio-host/main");
  const { PLAYTEST_SUITE_VERSION } = await import("@pressmake/protocol");
  const root = app.getPath("userData");
  assert.equal(path.resolve(root), path.resolve(process.env.HOME));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    if (requests.length > 1) return res.writeHead(503).end();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
      id: "chatcmpl-local", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000),
      model: "studio-fixture", choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n");
    send({ role: "assistant" });
    await wait(Number(process.env.MODEL_DELAY_MS ?? 2000));
    send({ content: JSON.stringify({
      script: [
        "def paint(name, color):",
        "    obj = bpy.context.object", "    obj.name = name",
        "    mat = bpy.data.materials.new(name)", "    mat.diffuse_color = color",
        "    obj.data.materials.append(mat)",
        "width = PM_PARAMS['width']",
        "bpy.ops.mesh.primitive_cube_add(size=1, location=(0,0,0.46), scale=(width,2.6,0.4))",
        "paint('Body', (0.85,0.24,0.07,1))",
        "bpy.ops.mesh.primitive_cube_add(size=1, location=(0,0.15,0.83), scale=(0.8,1.2,0.4))",
        "paint('Cabin', (0.09,0.2,0.25,1))",
        "for x, side in [(-0.55,'L'),(0.55,'R')]:",
        "    for y, axle in [(-0.8,'F'),(0.8,'R')]:",
        "        bpy.ops.mesh.primitive_cylinder_add(radius=0.29, depth=0.2, location=(x,y,0.29), rotation=(0,math.pi/2,0))",
        "        paint('Wheel_'+axle+side, (0.02,0.02,0.02,1))",
      ].join("\n"),
      params: { width: { type: "number", min: 0.5, max: 3, value: 1 } },
      preserveNodes: ["Body", "Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"],
    }) });
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const secretStore = new InMemorySecretStore();
  const aiRuntime = new DesktopAiRuntime(secretStore, { settingsFilePath: path.join(root, "ai-settings.json") });
  await aiRuntime.saveSettings({ activeEngine: "pi-byok", byok: {
    presetId: "custom-openai", providerId: "custom-openai", modelId: "studio-fixture",
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", apiProtocol: "openai-completions",
  } });
  const worker = new StudioWorkerBridge({ workerEntryPath: path.join(dist, "worker/studio-worker.js"),
    engineOptions: {}, aiRuntime, playtest: { suiteVersion: PLAYTEST_SUITE_VERSION,
      async run() { throw Error("Unexpected playtest"); } } });
  const events = [];
  worker.onLocal3dProgress(event => { events.push(event); console.log(new Date().toISOString(), event); });
  const partition = session.fromPartition("local-3d-qa");
  partition.protocol.handle("pressmake", async req => {
    const url = new URL(req.url);
    if (url.host !== "workbench" || url.pathname.includes("..") || !/^\/[\w./-]+$/.test(url.pathname)) {
      return new Response(null, { status: 403 });
    }
    const mime = { ".css": "text/css", ".js": "application/javascript", ".html": "text/html", ".svg": "image/svg+xml" };
    try {
      const body = await readFile(path.join(apps, "workbench/dist", url.pathname));
      return new Response(body, { headers: { "content-type": mime[path.extname(url.pathname)] ?? "application/octet-stream" } });
    } catch { return new Response(null, { status: 404 }); }
  });
  partition.webRequest.onBeforeRequest((details, cb) => cb({ cancel: /^https?:/.test(details.url) }));
  const win = new BrowserWindow({ show: false, focusable: false, width: 1280, height: 720, titleBarStyle: "hiddenInset",
    webPreferences: { preload: path.join(dist, "preload/index.cjs"), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, session: partition } });
  const run = expr => win.webContents.executeJavaScript(expr);
  const until = async (expr, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!(await run(expr))) {
      if (Date.now() > end) throw Error("Timed out waiting for " + expr);
      await wait(50);
    }
  };
  const cdp = win.webContents.debugger;
  cdp.attach();
  const capture = async name => {
    if (!process.env.QA_DIR) return;
    const [width, height, scale] = await run("[innerWidth, innerHeight, 1/devicePixelRatio]");
    const { data } = await cdp.sendCommand("Page.captureScreenshot", {
      format: "png", clip: { x: 0, y: 0, width, height, scale },
    });
    const png = Buffer.from(data, "base64");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
    await mkdir(process.env.QA_DIR, { recursive: true });
    await writeFile(path.join(process.env.QA_DIR, name + ".png"), png);
  };
  let ipc;
  try {
    await worker.start();
    ipc = registerDesktopIpc({ mainWindow: win, worker, secretStore, aiRuntime, managedProjectsRoot: path.join(root, "projects"),
      isPackaged: false, offlineVerification: true });
    await win.loadURL("pressmake://workbench/index.html");
    await until("!!window.__PM_WORKBENCH_TEST__");
    await run(`window.api = window.__PM_WORKBENCH_TEST__; window.d = window.pressmakeDesktop;
      window.q = s => document.querySelector(s); window.events = [];
      d.onLocal3dProgress(e => events.push(e)); api.waitForInit()`);
    const project = await run(`d.createManagedProject({ name: "Studio QA", engineId: "three-3d",
      skeletonId: "reedlight-post", autoBootstrapV1: false })`);
    await mkdir(path.join(project.workspaceDir, "assets/models"), { recursive: true });
    await copyFile(path.resolve(apps, "../packages/engines/three-3d/templates/toy-warehouse-night-race/assets/art-kit/models/kart-fleet/kart_manta.glb"),
      path.join(project.workspaceDir, "assets/models/shiro_gt.glb"));
    await run(`api.setLocale("zh-CN"); api.setTheme("dark");
      api.syncFromHost().then(() => { api.enterWorkspace("assets"); q("[data-assets-cat=model3d]").click(); })`);
    console.log("Capabilities", await run("d.getLocal3dCapabilities()"));
    await until(`!!q('#studio3d-shelf-list [data-rel-path="assets/models/shiro_gt.glb"]')`);
    await run(`q('#studio3d-shelf-list [data-rel-path="assets/models/shiro_gt.glb"]').click();
      q('[data-ai3d-category="vehicle"]').click(); window.input = q("#ai-3d-prompt-input");
      input.value = "把这个汽车优化的精致一些，像个3A游戏的载具"; input.dispatchEvent(new Event("input", { bubbles: true }))`);
    await until(`q("#ai-3d-cap-badge").dataset.engineState === "ready"`);
    await until(`q("#studio3d-telemetry").textContent.includes("面")`);
    for (const height of [700, 760, 720]) {
      win.setContentSize(1280, height);
      await until("innerWidth === 1280 && innerHeight === " + height);
      const gaps = await run(`["#btn-studio3d-new", "#btn-studio3d-import-local"].map(id => {
        const el = q(id), r = el.getBoundingClientRect();
        return [r.top + 1, r.bottom - 1].every(y => el.contains(document.elementFromPoint(r.left + r.width / 2, y)))
          ? innerHeight - r.bottom : -1;
      })`);
      console.log("Bottom clearances", height, gaps);
      assert.ok(gaps.every(gap => gap >= 0));
      await capture("workshop-" + height);
    }
    // Referential edit prompt on non-editable shiro_gt.glb first shows the honest V3 guard;
    // confirming "Generate as New Model" then submits immediately.
    const submitBtnCoords = await run(`(() => {
      const r = q("#btn-ai-3d-generate").getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.sendCommand("Input.dispatchMouseEvent", { type, ...submitBtnCoords, button: "left", clickCount: 1 });
    }
    await until('q("#studio3d-referential-guard").offsetHeight > 0');
    const state = `[q("#btn-ai-3d-generate").disabled, q("#studio3d-local3d-progress").offsetHeight > 0,
      !!q("#studio3d-shelf-list .is-generating")]`;
    const coords = await run(`(() => {
      const button = q("#btn-studio3d-ref-guard-new");
      button.addEventListener("click", () => { window.atClick = ${state}; }, { once: true });
      const r = button.getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await cdp.sendCommand("Input.dispatchMouseEvent", { type, ...coords, button: "left", clickCount: 1 });
    }
    const submitted = await run("window.atClick");
    console.log("At click [disabled, progress, shelf]", submitted);
    assert.deepEqual(submitted, [true, true, true]);
    await until('q("#studio3d-local3d-stage").innerText.includes("编写") && q("#studio3d-local3d-elapsed").innerText');
    await capture("progress");
    await until('events.some(e => ["failed", "preview_ready"].includes(e.stage))', 250_000);
    assert.equal(events.at(-1).stage, "preview_ready");
    assert.ok(events.some(event => event.stage === "running_blender"));
    assert.equal(requests.length, 1);
    assert.match(requests[0], /把这个汽车/);
    assert.match(requests[0], /vehicle/);
    await until('q("#studio3d-local3d-preview").offsetHeight > 0 && !q("#btn-local3d-adopt").disabled');
    await capture("preview");
    await run(`q('#studio3d-shelf-list [data-rel-path="assets/models/shiro_gt.glb"]').click();
      q("#btn-studio3d-new").click(); input.focus()`);
    for (const type of ["keyDown", "keyUp"]) {
      await cdp.sendCommand("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    }
    await until('q("#studio3d-referential-guard").offsetHeight > 0');
    await run('q("#btn-studio3d-ref-guard-new").click()');
    await until('q("#studio3d-local3d-error").offsetHeight > 0');
    assert.equal(events.at(-1).stage, "failed");
    assert.equal(requests.length, 2);
    await wait(4800); // The old error toast would have disappeared.
    assert.ok(await run('q("#studio3d-local3d-error").offsetHeight > 0'));
    assert.match(await run('q("#studio3d-local3d-error").innerText'), /对话模型/);
    await capture("error");
    assert.deepEqual(await run("events"), events);
    assert.equal(new Set(events.map(event => event.jobId)).size, 2);
    for (const event of events) {
      assert.equal(event.sessionId, project.projectSessionId);
      assert.equal(event.projectId, project.project.projectId);
      const job = events.filter(e => e.jobId === event.jobId);
      assert.equal(event.candidateId, job[0].candidateId);
      assert.equal(event.sequence, job.indexOf(event) + 1);
    }
    console.log("Local 3D round trip passed", events.length, "events");
  } finally {
    ipc?.dispose();
    win.destroy();
    await worker.stop();
    server.close();
  }
}
