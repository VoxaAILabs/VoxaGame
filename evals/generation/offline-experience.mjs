// Real offline calibrations, not generated model runs. Only mutate disposable builds.
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomInt } from "node:crypto";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "../../packages/engines/three-3d/dist/index.js";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { ExperienceProbeSchema, PlaytestEvidenceSchema, canonicalJson } from "@pressmake/protocol";
import { verifyBuiltArtifactOnDisk, sha256Hex, normalizeAndHashManifest } from "@pressmake/protocol/node";

const {values} = parseArgs({options: {
  out: { type: "string" }, sealed: { type: "string" }, "build-ms": { type: "string" },
  audio: { type: "string", default: "unavailable" }, case: { type: "string", multiple: true },
  seed: { type: "string", default: "42" },
}});
const budget = Number(values["build-ms"]), seed = Number(values.seed);
if (!values.out || !Number.isSafeInteger(budget) || budget <= 0 || !Number.isSafeInteger(seed) ||
    !["unavailable", "measure", "capture"].includes(values.audio)) {
  throw Error("Provide a new --out, explicit --build-ms and optional --sealed, --audio and --seed.");
}
const root = path.resolve(values.out);
const git = (...args) => execFileSync("git", args, { cwd: new URL("../../", import.meta.url), encoding: "utf8" }).trim();
const sourceHead = git("rev-parse", "HEAD"), sourceDirty = !!git("status", "--porcelain");
if (sourceDirty) throw Error("Build and use a clean checkout for a reproducible offline calibration");
const templates = {
  action: { skeletonId: "pixel-dash", dimension: "2D", mode: "real-time",
    probe: { action: "Run across the roof", expected: "Advance along the platform",
      desktop: [{type:"key",code:"ArrowRight",holdMs:420}],
      mobile: [{type:"tap",at:{target:"move-right"},holdMs:420}] },
    alternative: { action: "Use the dash", expected: "Consume the dash and move",
      desktop: [{type:"key",code:"KeyX"}], mobile: [{type:"tap",at:{target:"boost"}}] } },
  race: { skeletonId: "unbound-nightline", dimension: "3D", mode: "real-time",
    probe: { action: "Accelerate off the neon starting line", expected: "Advance along the closed circuit",
      desktop: [{type:"key",code:"ArrowUp",holdMs:850}],
      mobile: [{type:"multiTap",points:[{target:"move-forward"}],holdMs:850}] } },
  strategy: { skeletonId: "clockwork-puzzle-pilot", dimension: "3D", mode: "turn decision" },
  ...(values.sealed ? { sealed: { dimension: "3D", mode: "real-time" } } : {}),
};
const ids = values.case ?? Object.keys(templates);
if (new Set(ids).size !== ids.length || ids.some(id => !Object.hasOwn(templates, id))) throw Error("Unknown or repeated calibration case");
await mkdir(root, { mode: 0o700 });
const json = (file, data) => writeFile(file, JSON.stringify(data, null, 2) + "\n", {mode:0o600});

// Fault injection at a host boundary in an isolated copy. Original game sources,
// artifact and project hooks are left intact. Neither the probe nor the gate changes.
async function dropKeyboard(artifact) {
  const file = artifact.manifest.files.find(f => f.contentType.startsWith("text/javascript"));
  if (!file) throw Error("No script for the input loss calibration");
  const script = path.join(artifact.outDir,file.path);
  const bytes = Buffer.concat([Buffer.from(
    'window.addEventListener("keydown", e => { if (window.__PRESSMAKE__?.getSnapshot()?.phase === "playing") e.stopImmediatePropagation(); }, true);\n'),
    await readFile(script)]);
  await writeFile(script, bytes);
  const files = artifact.manifest.files.map(f => f === file ? { ...f, bytes:bytes.length, sha256Hex:sha256Hex(bytes) } : f);
  const {canonicalManifest: manifest,artifactDigestHex,artifactDigestLabel} = normalizeAndHashManifest({
    ...artifact.manifest,files,totalBytes: files.reduce((sum,f) => sum + f.bytes,0),
  });
  const {builtFromSourceRev, ...copy} = artifact;
  return { ...copy, manifest, artifactDigestHex, artifactDigestLabel };
}

async function prepare(id, dir) {
  const item = templates[id];
  const game = path.join(dir,"game"), out = path.join(dir,"build");
  if (id === "sealed") {
    const input = JSON.parse(await readFile(values.sealed,"utf8"));
    const {canonicalOutDir} = await verifyBuiltArtifactOnDisk(input.artifact);
    await cp(canonicalOutDir, out, {recursive:true,errorOnExist:true,force:false});
    return {artifact:{ ...input.artifact,outDir:out },profile:input.profile,scene:input.startSceneId,
      intent:input.experienceReviewRequest?.intent, alternative:input.experienceReviewRequest?.alternative};
  }
  const engine = item.dimension === "2D" ? new Phaser2DEngineAdapter() : new Three3DEngineAdapter();
  await engine.scaffold(game, item.skeletonId, "");
  const design = JSON.parse(await readFile(path.join(game, "design-constraints.json"),"utf8"));
  const profile = engine.playtestProfile({skeletonId:item.skeletonId});
  profile.experienceProbe = ExperienceProbeSchema.parse(item.probe ?? design.experienceProbe);
  if (design.regressionProbes) profile.regressionProbes = design.regressionProbes.map(p => ExperienceProbeSchema.parse(p));
  let alternative = item.alternative;
  if (id === "race") {
    const probe = profile.experienceProbe;
    alternative = { action:"Steer off the starting line", expected:"Compare turning with straight acceleration",
      desktop:[probe.desktop[0],{type:"chord",codes:["ArrowUp","ArrowRight"],holdMs:850}],
      mobile:[probe.mobile[0],{type:"multiTap",points:[{target:"move-forward"},{target:"right"}],holdMs:850}] };
  }
  return {artifact:await engine.build(game,out,{timeoutMs:budget}),profile,scene:profile.defaultSceneId,
    intent:design.creatorRequest || design.coreLoop, coreLoop:design.coreLoop, keyChoices:design.keyChoices, alternative};
}

const summary = [];
for (const id of ids) {
  const {dimension, mode} = templates[id];
  const jobs = ["reference", id === "action" ? "drop-keyboard" : "replicate"];
  if (randomInt(2)) jobs.reverse();
  const pair = path.join(root,id);
  await mkdir(pair);
  for (const [order, arm] of jobs.entries()) {
    const dir = path.join(pair, arm);
    await mkdir(dir);
    const start = performance.now();
    const report = {case:{id,dimension,mode}, order, arm,sourceHead,sourceDirty,status:"failed",
      model:null,effort:null,providerInvoked:false,usage:{costUsd:0},externalMedia:false,toolCalls:{},
      measurementKind:"offline-replay"};
    try {
      const prepared = await prepare(id,dir);
      const {profile, scene, intent, coreLoop, keyChoices, alternative} = prepared;
      if (!intent || !profile.experienceProbe) throw Error("Missing intent or probe");
      report.case.prompt = intent;
      report.case.watchFor = profile.experienceProbe.expected;
      const request = { audio: values.audio, intent, coreLoop, keyChoices,
        ...(alternative ? {alternative:ExperienceProbeSchema.parse(alternative)} : {}) };
      const artifact = arm === "drop-keyboard" ? await dropKeyboard(prepared.artifact) : prepared.artifact;
      await verifyBuiltArtifactOnDisk(artifact);
      report.artifact = artifact.artifactDigestHex;
      report.frozen = JSON.parse(JSON.stringify({seed,scene,profile,request,buildBudgetMs:budget,concurrency:1,
        tools:["sealed-playtest"],media:"local-only",baseArtifact:prepared.artifact.artifactDigestHex}));
      report.inputHash = sha256Hex(canonicalJson(report.frozen));
      report.toolCalls.sealedPlaytest = 1;
      const runner = new PlaywrightPlaytestRunner();
      report.evidence = PlaytestEvidenceSchema.parse(await runner.run({
        artifact,profile,seed,startSceneId:scene,experienceReviewRequest:request,
        evidenceOutputDir:path.join(dir,"evidence"),evidenceBaseDir:dir,
      }));
      const evidence = report.evidence;
      report.status = evidence.promotable && evidence.verificationLevel === "gameplay_verified" ? "playable" : "failed";
      report.failures = evidence.assertions.filter(a => !a.passed).map(a => [a.viewportId,a.id,a.message]);
    } catch(e) { report.error = String(e); }
    report.elapsedMs = Math.round(performance.now()-start);
    await json(path.join(dir,"report.json"), report);
    const row = {id,arm,status:report.status,inputHash:report.inputHash,ms:report.elapsedMs,
      failures:report.failures,error:report.error, views:report.evidence?.experienceReview?.views.map(v => ({
        id:v.viewportId,inputs:v.inputs.length,frames:v.frames.length,audio:v.audio.status,
        findings:Object.fromEntries(v.findings.map(f => [f.aspect,f.status])),
      }))};
    summary.push(row);
    console.log(JSON.stringify(row));
    await json(path.join(root,"summary.json"),summary);
    if (!row.views?.length || row.views.some(v=>!v.inputs || !v.frames) ||
        (arm === "drop-keyboard" ? !row.failures?.some(([vp,check]) => vp === "desktop" && check === "real_input_moves_player")
          : row.status !== "playable")) process.exitCode=1;
  }
}
