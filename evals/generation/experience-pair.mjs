// Never run a model here. The public directory contains only anonymous, rechecked media.
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { canonicalJson, PlaytestEvidenceSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { readReviewMedia } from "@pressmake/playtest/kernel";
import { compareGenerationReports } from "./compare.mjs";
import { DEFAULT_PRE_REGISTERED_THRESHOLDS } from "./phase2-eval-harness.mjs";

const read = async file => JSON.parse(await readFile(file,"utf8"));
const write = (file, value) => writeFile(file, JSON.stringify(value,null,2)+"\n",{flag:"wx",mode:0o600});
const same = (a,b) => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b);
const dimensions = ["readability","consequence","choice","pacing","sound","replay"];

export function matchPair(a,b) {
  const reasons = [];
  const require = (value,label) => { if (!value) reasons.push(label); };
  require(same(a.case,b.case) && a.case?.prompt && a.case?.watchFor,"brief");
  require(same(a.measurementKind,b.measurementKind),"measurement kind");
  const offline = a.measurementKind === "offline-replay";
  if (offline) {
    require(a.frozen && same(a.frozen,b.frozen) && a.inputHash === b.inputHash &&
      a.inputHash === sha256Hex(canonicalJson(a.frozen)), "offline conditions");
    require(a.sourceHead === b.sourceHead && /^[0-9a-f]{40}$/.test(a.sourceHead) &&
      a.sourceDirty === false && b.sourceDirty === false, "offline source revision");
    require([a,b].every(r=>r.providerInvoked === false && r.model === null && r.effort === null &&
      r.externalMedia === false && r.usage?.costUsd === 0), "offline provenance");
  } else {
    // The existing comparator measures a change in effort on a fixed build.
    // This experiment fixes effort and varies the source build. All its other
    // provenance, submission, environment and budget checks still apply.
    const check = compareGenerationReports(a,b);
    for (const issue of check.blockers) if (!["source_head_not_equal","effort_not_varied"].includes(issue.code))
      reasons.push(issue.code);
    require(check.before.sourceHead && check.after.sourceHead && a.measurementKind === "measured", "clean source receipts");
    require(a.effort && a.effort === b.effort && a.repeatIndex === b.repeatIndex, "same effort and repeat");
    require(a.reviewPolicy && same(a.reviewPolicy,b.reviewPolicy) && a.externalMedia === false &&
      a.reviewPolicy.audio === "unavailable" && a.reviewPolicy.externalMedia === false &&
      same(a.reviewPolicy.tools,["playtestCandidate"]) && a.reviewPolicy.concurrency === 1, "tool and media policy");
    require([a,b].every(r => r.usage?.provider && r.usage.modelId === r.model &&
      r.inputHash && r.promptHash && r.submittedPromptHash), "provider or input identity missing");
  }
  const contexts = [];
  for (const r of [a,b]) {
    const parsed = PlaytestEvidenceSchema.safeParse(r.evidence);
    if (!parsed.success || parsed.data.artifactDigestHex !== r.artifact) {
      reasons.push("missing or unbound evidence");
      continue;
    }
    const ev = parsed.data;
    const views = ev.experienceReview?.views ?? [];
    require(ev.environments.every(e => views.some(v => v.viewportId === e.viewportId &&
      v.inputs.some(i=>i.run==="primary") && ["before","during","after"].every(role =>
        v.frames.some(f=>f.run==="primary" && f.role===role)))), "incomplete action evidence");
    const policy = offline ? r.frozen : r.reviewPolicy;
    const expected = offline ? policy?.profile?.viewports?.map(v=>[v.id,v.width,v.height]) : policy?.viewports;
    require(ev.seed === policy?.seed && same(expected,ev.environments.map(v=>[v.viewportId,v.viewportWidth,v.viewportHeight])),
      "recorded seed or viewport differs from plan");
    require(!offline || (r.frozen?.scene === ev.startSceneId && same(r.frozen?.profile?.experienceProbe,ev.experienceProbe)),
      "offline replay differs from plan");
    require(ev.experienceReview?.intentDigestHex === (offline ? sha256Hex(r.case?.prompt ?? "") : r.promptHash),"intent binding");
    const mode = offline ? policy?.request?.audio : policy?.audio;
    require(views.every(v => (!v.audio.tracks.length || mode === "capture") &&
      (!v.audio.windows.length || mode === "capture" || mode === "measure")), "audio policy");
    contexts.push([ev.testSuiteVersion, ev.startSceneId, ev.seed, ev.environments.map(v =>
      [v.browserName,v.browserVersion,v.viewportId,v.viewportWidth,v.viewportHeight,v.renderMode,v.gpuBackend])]);
  }
  require(same(...contexts), "runtime or rendering environment");
  return [...new Set(reasons)];
}

async function copySide(side,publicDir) {
  const {dir,report} = side;
  const root = report.measurementKind === "offline-replay" ? dir : path.join(dir,"game/.pressmake/cas");
  if (await realpath(root) !== root) throw Error("Unexpected evidence root link");
  const stored = new Map();
  const copy = async (ref,ext) => {
    if (!ref.path.endsWith("."+ext)) throw Error("Unexpected evidence type");
    if (!stored.has(ref.path)) {
      const data = await readReviewMedia(root,ref);
      const name = randomUUID()+"."+ext;
      await writeFile(path.join(publicDir,name), data, {flag:"wx",mode:0o600});
      stored.set(ref.path,name);
    } else if (!ref.path.endsWith("/"+ref.sha256Hex+"."+ext)) throw Error("Inconsistent frame reference");
    return stored.get(ref.path);
  };
  const result=[];
  for (const view of report.evidence.experienceReview.views) {
    for (const run of ["primary","alternative"]) {
      const frames=[];
      for (const frame of view.frames.filter(f=>f.run===run)) {
        frames.push({ role:frame.role, ms:frame.atMs, error:frame.uncertaintyMs,
          image:await copy(frame,"png"), crop:frame.crop && await copy(frame.crop,"png") });
      }
      if (!frames.length) continue;
      const audio=[];
      if (run==="primary") for (const track of view.audio.tracks) {
        audio.push({ms:track.atMs,src:await copy(track,"wav")});
      }
      result.push({viewport:view.viewportId,run,frames,audio,
        inputs:view.inputs.filter(i=>i.run===run).map(i=>({ms:i.atMs,control:i.control})),
        measured:run==="primary" && ["measured","captured"].includes(view.audio.status)});
    }
  }
  return result;
}

export async function makePair(before,after,out) {
  const paths = await Promise.all([before,after].map(d=>realpath(d)));
  if (paths.some((p,i)=>p===paths[1-i]||p.startsWith(paths[1-i]+path.sep))) throw Error("Use independent run directories");
  const destination=path.join(await realpath(path.dirname(path.resolve(out))),path.basename(out));
  if (paths.some(p=>destination===p||destination.startsWith(p+path.sep))) throw Error("Keep output outside both runs");
  const sides = await Promise.all(paths.map(async dir=>({dir,report:await read(path.join(dir,"report.json"))})));
  if (sides[0].report.evidence?.evidenceId && sides[0].report.evidence.evidenceId===sides[1].report.evidence?.evidenceId)
    throw Error("Duplicate playtest receipt");
  const reasons=matchPair(...sides.map(s=>s.report));
  await mkdir(out,{mode:0o700});
  const pair=randomUUID();
  if(randomInt(2)) sides.reverse();
  const key={pair,dimensions,reasons,sides:sides.map(({dir,report:r})=>({dir,status:r.status,sourceHead:r.sourceHead,
    sourceDirty:r.sourceDirty, inputHash:r.inputHash,usage:r.usage??null,costUsd:r.usage?.costUsd??null,failures:r.failures??[],
    elapsedMs:r.elapsedMs,error:r.error??null,artifact:r.artifact,toolCalls:r.toolCalls,model:r.model,effort:r.effort,
    machine:r.evidence?.experienceReview?.views.map(v=>[v.viewportId,v.findings])}))};
  const publicDir=path.join(out,"blind");
  const data={pair,dimensions,brief:sides[0].report.case?.prompt,watch:sides[0].report.case?.watchFor,versions:[]};
  if (!reasons.length) {
    try {
      await mkdir(publicDir,{mode:0o700});
      for(const side of sides) data.versions.push(await copySide(side,publicDir));
      const template=await readFile(new URL("./experience-review.html",import.meta.url),"utf8");
      const html=template.replace("/*PAYLOAD*/",()=>JSON.stringify(data).replaceAll("<","\\u003c"));
      await writeFile(path.join(publicDir,"index.html"),html,{flag:"wx",mode:0o600});
    } catch(error) { reasons.push("Media unavailable: "+String(error)); }
  }
  await write(path.join(out,"key.json"),key);
  return {pair,status:reasons.length?"insufficient":"awaiting-independent-ratings",reasons};
}

export function tally(key,ballots) {
  const seen=new Set();
  if (key.reasons.length) throw Error("Unmatched evidence cannot receive a preference");
  const votes=Object.fromEntries(dimensions.map(d=>[d,{A:0,B:0,tie:0,insufficient:0}]));
  for (const ballot of ballots) {
    const rater=ballot.rater?.trim();
    if (!rater || seen.has(rater) || ballot.pair!==key.pair || !ballot.reason?.trim() || ballot.source!=="human")
      throw Error("Each reviewer must submit one independent, reasoned ballot for this pair");
    seen.add(rater);
    for(const dimension of dimensions) {
      const vote=ballot.votes?.[dimension];
      if (!Object.hasOwn(votes[dimension],vote)) throw Error("Missing or invalid rating");
      votes[dimension][vote]++;
    }
  }
  const min=DEFAULT_PRE_REGISTERED_THRESHOLDS.minHumanRatersPerPair;
  return {pair:key.pair,reviewers:seen.size,dimensions:votes,
    status:seen.size<min?"awaiting-independent-ratings":
      Object.values(votes).some(v=>v.A+v.B+v.tie>=min)?"recorded":"insufficient"};
}

if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  const {values:v}=parseArgs({options:{before:{type:"string"},after:{type:"string"},out:{type:"string"},
    key:{type:"string"},ballot:{type:"string",multiple:true}}});
  if(!v.out || (!v.key && !(v.before&&v.after))) throw Error("Supply --before and --after or --key and --ballot plus --out");
  if(v.key) await write(v.out,tally(await read(v.key),await Promise.all((v.ballot??[]).map(read))));
  else {
    const result=await makePair(v.before,v.after,v.out);
    console.log(JSON.stringify(result));
    if(result.reasons.length) process.exitCode=1;
  }
}
