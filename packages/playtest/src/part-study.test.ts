import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateProceduralGlbBuffer } from "@pressmake/core";
import { PartStudySchema, rankPartStudies, summarizeSceneAudits } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromiumRenderingArgs, resolveChromiumBinary } from "./browser.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import { IN_PAGE_PART_STUDY_FN, IN_PAGE_RUN_SCENE_AUDIT_FN, inPagePartStudy,
  parseSceneAuditViewportReport } from "./scene-audit.js";

// Actual draw list and canvas identity gate. All modules and fixtures are local.
const origin = "https://study.invalid";
const runtime = fileURLToPath(new URL("../../three-runtime/dist/", import.meta.url));
const three = path.dirname(path.dirname(createRequire(new URL("../../three-runtime/package.json", import.meta.url)).resolve("three")));
const fixture = `<style>body{margin:0;overflow:hidden}</style>
  <script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
  <script type="module">
    import * as T from "three";
    import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
    import { registerSceneProbe } from "/runtime/scene-probe.js";
    const scene = new T.Scene(), camera = new T.PerspectiveCamera(60,innerWidth/innerHeight,.1,100);
    scene.add(camera);
    const renderer = new T.WebGLRenderer({preserveDrawingBuffer:true});
    renderer.setSize(innerWidth,innerHeight);
    renderer.setClearColor(0x172334);
    document.body.append(renderer.domElement);
    const entry = registerSceneProbe({renderer,scene,camera,auditOriginalGeometry:true,getHeroObject:()=>window.focusPart});
    const mesh = (geom,x,y,z,color=0x6495cb,parent=scene)=>{
      const o = new T.Mesh(geom,new T.MeshBasicMaterial({color}));
      parent.add(o); o.position.set(x,y,z); return o;
    };
    function draw(){
      renderer.render(scene,entry.camera);
      window.__pmMarkGameplayCanvas();
    }
    Object.assign(window,{T,scene,camera,renderer,entry,draw,mesh,mergeGeometries});
  </script>`;

describe("submitted part study", () => {
  let browser: Browser, page: Page;
  beforeAll(async () => {
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({ headless: true, chromiumSandbox: true,
      ...(executablePath ? { executablePath } : {}), args: chromiumRenderingArgs(true, process.env.PRESSMAKE_REQUIRE_HARDWARE_3D === "1") });
  });
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 512, height: 320 } });
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const p = url.pathname;
      if (p === "/") return route.fulfill({ contentType: "text/html", body: fixture });
      const root = p.startsWith("/runtime/") ? runtime : three;
      return route.fulfill({ path: path.join(root, p.replace(/^\/(runtime|three)\//, "")), contentType: "text/javascript" });
    });
    await page.goto(origin);
    await page.waitForFunction("!!window.draw");
  });
  afterEach(async () => { await page.close(); });
  afterAll(async () => { await browser.close(); });

  async function study(point?: {x: number; y: number}) {
    return PartStudySchema.parse(await page.evaluate(inPagePartStudy(point)));
  }

  it("does not count a fully faded foreground mesh with default depth writes as visible", async () => {
    await page.evaluate(`{
      mesh(new T.BoxGeometry(.2,.2,.2),-.4,0,-1);
      window.focusPart = mesh(new T.SphereGeometry(.4,32,32),.35,0,-1,0xffffff,camera);
      focusPart.material.transparent = true;
      focusPart.material.opacity = 0;
      draw();
    }`);
    const faded = await study();
    expect(faded.parts.some(p => p.cues.includes("focal"))).toBe(false);
    await page.evaluate("focusPart.material.opacity = .6; draw()");
    expect((await study()).parts.some(p => p.cues.includes("focal"))).toBe(true);
  });

  it("separates a moving console behind a registered dial, ignores hidden tessellation and keeps tiny controls", async () => {
    await page.evaluate(`{
      window.panel = mesh(mergeGeometries([
        new T.BoxGeometry(.65,.5,.09).translate(-.48,0,0),
        new T.BoxGeometry(.65,.5,.09).translate(.48,0,0)
      ]),0,-.15,-1.45,0x3765aa,camera);
      window.focusPart = mesh(new T.TorusGeometry(.095,.025,12,64),-.48,-.15,-1.29,0xefd470,camera);
      window.switchPart = mesh(new T.PlaneGeometry(.06,.06),0,0,-1.1,0xd47238,camera);
      window.hidden = mesh(new T.SphereGeometry(.04,128,128),-.48,-.15,-1.5,0xeeeeee,camera);
      mesh(new T.BoxGeometry(),1e3,0,-2);
      mesh(new T.PlaneGeometry(.3,.3),0,.25,-1).visible=false;
      draw();
    }`);
    const first = await study({x:.5,y:.5});
    expect(first.parts).toHaveLength(4);
    expect(first.parts[0]!.cues).toContain("input");
    expect(first.parts[0]!.share).toBeLessThan(.01);
    expect(first.parts.filter(p => p.cues.includes("island"))).toHaveLength(2);
    expect(first.parts.filter(p => p.cues.includes("focal"))).toHaveLength(1);
    expect(first.parts.every(p => p.cues.includes("camera-linked"))).toBe(true);
    await page.evaluate("hidden.visible=false; draw()");
    expect(await study({x:.5,y:.5})).toEqual(first);
    const before = await page.evaluate("renderer.info.render.frame");
    const noInput = await study();
    expect(await page.evaluate("renderer.info.render.frame")).toEqual(before);
    expect(noInput.parts[0]!.cues).toContain("island");
    await page.evaluate("panel.position.z=-1;draw()");
    const after = await study();
    expect(after.parts.some(p => p.cues.includes("focal"))).toBe(false);
    const ranked = rankPartStudies([noInput,after]);
    expect(ranked.filter(p => p.seen === 2 && p.peakIndex === 1)).toHaveLength(2);
    const report = parseSceneAuditViewportReport(await page.evaluate(IN_PAGE_RUN_SCENE_AUDIT_FN), "desktop");
    expect(report?.partStudy).toEqual(after);
    expect(summarizeSceneAudits([report!]).viewports[0]?.partStudy).toEqual(after);
  });

  it("separates touching ranges but never trusts a fake range or material label", async () => {
    await page.evaluate(`{
      const g = mergeGeometries([
        new T.PlaneGeometry(.4,.4).translate(-.2,0,0),
        new T.PlaneGeometry(.4,.4).translate(.2,0,0)
      ]);
      window.joined = mesh(g,0,0,-1);
      g.userData.pressmakeParts = [{id:"author",start:0,count:6},{id:"other",start:6,count:6}];
      draw();
    }`);
    const valid = await study();
    expect(valid.parts).toHaveLength(2);
    expect(valid.parts.every(p=>p.cues.includes("range-hint"))).toBe(true);
    expect(JSON.stringify(valid)).not.toContain("author");
    await page.evaluate(`joined.geometry.userData.pressmakeParts[1].start=0;
      joined.material.userData.pressmakeMaterialIntent="custom"; draw()`);
    const invalid = await study();
    expect(invalid.parts).toHaveLength(1);
    expect(invalid.parts[0]!.cues).not.toContain("range-hint");
    expect(invalid.parts[0]!.cues).not.toContain("custom-shader");
    expect(valid.parts.reduce((sum,p)=>sum+p.share,0)).toBeCloseTo(invalid.parts[0]!.share,5);
    await page.evaluate("joined.geometry.setDrawRange(6,6);draw()");
    expect((await study()).parts[0]!.bounds[0]).toBeCloseTo(.5,2);
  });

  it("clips a close triangle instead of discarding it and respects the actual eye and viewport", async () => {
    await page.evaluate(`{
      const g = new T.BufferGeometry();
      g.setAttribute("position", new T.Float32BufferAttribute([-.1,-.03,-.18,.1,-.03,-.18,0,.05,.03],3));
      const blade = mesh(g,0,0,0);
      blade.material.side=T.DoubleSide;
      mesh(new T.BoxGeometry(.04,.04,.04),0,0,-.05);
      draw();
    }`);
    const s = await study();
    expect(s.parts).toHaveLength(1);
    expect(s.parts[0]!.cues).toContain("near-clipped");
    expect(s.parts[0]!.share).toBeGreaterThan(0);
    expect(s.parts[0]!.distance).toBeGreaterThan(.099);
    await page.evaluate("window.__PRESSMAKE_SCENE_PROBE__={...entry,camera:camera.clone()}");
    expect(await page.evaluate(IN_PAGE_PART_STUDY_FN)).toBeNull();
  });

  it("handles orthographic stylized instances, material layers and true occlusion without grading style", async () => {
    await page.evaluate(`{
      entry.camera = new T.OrthographicCamera(-1.6,1.6,1,-1,.01,100);
      const actor = new T.InstancedMesh(new T.OctahedronGeometry(.22),new T.MeshBasicMaterial({color:0x66c299}),4);
      [-.7,.7,.7,12].forEach((x,i)=>actor.setMatrixAt(i,new T.Matrix4().makeTranslation(x,0,i===2?-6:-2)));
      scene.add(actor);
      const screen = mesh(new T.PlaneGeometry(.16,.16),-.7,0,-1,0xffdda0);
      screen.material.transparent=true;screen.material.opacity=.4;screen.material.depthWrite=false;
      draw();
    }`);
    const s = await study();
    expect(s.parts).toHaveLength(2);
    expect(s.partial).toBe(true);
    expect(s.parts.every(p=>p.cues.includes("instance"))).toBe(true);
    expect(s.parts.filter(p=>p.cues.includes("layered"))).toHaveLength(1);
    const raw = await page.evaluate<Record<string,unknown>>(IN_PAGE_RUN_SCENE_AUDIT_FN);
    const {partStudy,...without} = raw;
    expect(partStudy).toEqual(s);
    const defects = (value: unknown) => parseSceneAuditViewportReport(value,"desktop","stylized-cel")?.defects;
    expect(defects(raw)).toEqual(defects(without));
    expect(defects({ ...raw, partStudy: { arbitrary:"text" } })).toEqual(defects(without));
  });

  it("keeps verified imported surfaces eligible even without a focal registration", async () => {
    const glb = generateProceduralGlbBuffer({ preset: "crate", scale: 1 }).glbBuffer;
    await page.evaluate(`(async () => {
      const { preloadManifestModels } = await import("/runtime/manifest-model-loader.js");
      const batch = await preloadManifestModels({ slots: [{
        slotId:"item",kind:"model3d",adoptedHash:"${sha256Hex(glb)}",
        adoptedPath:"data:model/gltf-binary;base64,${Buffer.from(glb).toString("base64")}"
      }] });
      const model = batch.getScene("item");
      if (!model) throw new Error(batch.get("item")?.error);
      model.position.z=-3; scene.add(model); draw();
    })()`);
    expect((await study()).parts.some(p=>p.cues.includes("surface-source"))).toBe(true);
  });

  it("distinguishes an exposed depth switch on two plates from overlap buried inside a housing", async () => {
    await page.evaluate(`{
      entry.camera = new T.OrthographicCamera(-1.6,1.6,1,-1,.01,100);
      const left = mesh(new T.PlaneGeometry(1,1),0,0,-2,0x13a97a);
      const right = mesh(new T.PlaneGeometry(1,1),0,0,-2,0xe09012);
      left.rotation.y=.4; right.rotation.y=-.4;
      draw();
    }`);
    const crossing = await study();
    expect(crossing.parts).toHaveLength(2);
    expect(crossing.parts.every(p=>p.cues.includes("depth-switch"))).toBe(true);
    await page.evaluate("mesh(new T.BoxGeometry(1.2,1.2,1),0,0,-2); draw()");
    const buried = await study();
    expect(buried.parts).toHaveLength(1);
    expect(buried.parts[0]!.cues).not.toContain("depth-switch");
    expect(buried.parts[0]!.cues).not.toContain("neighbour");
  });

  it("follows the morphed surface, not the bind pose, among repeated small fittings", async () => {
    await page.evaluate(`{
      const g = new T.PlaneGeometry(.35,.3);
      g.morphAttributes.position = [g.clone().translate(.6,0,0).attributes.position];
      window.lever = mesh(g,-.3,0,-1.5,0xe09012);
      const bits = new T.InstancedMesh(new T.BoxGeometry(.08,.08,.03),new T.MeshBasicMaterial(),48);
      for(let i=0;i<48;i++)bits.setMatrixAt(i,new T.Matrix4().makeTranslation((i%12-5.5)*.13,.28+Math.floor(i/12)*.11,-1.5));
      scene.add(bits); window.focusPart=bits; draw();
    }`);
    const a = await study();
    expect(a.parts).toHaveLength(16);
    expect(a.parts[0]!.cues).toContain("morph");
    expect(a.parts[0]!.bounds[2]).toBeLessThan(.5);
    await page.evaluate("lever.morphTargetInfluences[0]=1;draw()");
    const b = await study();
    expect(b.parts[0]!.key).toBe(a.parts[0]!.key);
    expect(b.parts[0]!.bounds[0]).toBeGreaterThan(.5);
  });

  it("falls back to local uncertain patches for a large unlabelled batch and never accepts an offscreen hint", async () => {
    await page.evaluate(`{
      const g = mergeGeometries([
        new T.PlaneGeometry(.65,.3,100,100).translate(-.5,0,0),
        new T.PlaneGeometry(.55,.3).translate(.5,0,0),
        new T.PlaneGeometry(.55,.3).translate(40,0,0)
      ]);
      mesh(g,0,0,-1.5);
      draw();
    }`);
    const batch = await study();
    expect(batch.partial).toBe(true);
    expect(batch.parts).toHaveLength(2);
    expect(batch.parts.every(p=>p.cues.includes("patch"))).toBe(true);
    expect(batch.parts.some(p=>p.visibleTriangles===2)).toBe(true);
  });

  it("returns no fabricated regions for an unregistered renderer or a 2D canvas", async () => {
    expect(await page.evaluate(IN_PAGE_PART_STUDY_FN)).toBeNull();
    await page.evaluate(`{
      renderer.domElement.remove(); delete window.__PRESSMAKE_SCENE_PROBE__;
      const canvas = document.body.appendChild(document.createElement("canvas"));
      canvas.getContext("2d").fillRect(0,0,20,20);
      window.__pmMarkGameplayCanvas();
    }`);
    expect(await page.evaluate(IN_PAGE_PART_STUDY_FN)).toBeNull();
    expect(inPagePartStudy({x:Infinity,y:.5})).toBe(IN_PAGE_PART_STUDY_FN);
  });
});
