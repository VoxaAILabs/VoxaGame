import { expect, it } from "vitest";
import { canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { matchPair, tally } from "./experience-pair.mjs";

const digest = "e".repeat(64);
const key = { pair: "test", reasons: [] };
const ballot = (rater: string, vote: string) => ({
  pair:"test", source:"human", rater, reason:"Check the second turn",
  votes:Object.fromEntries(["readability","consequence","choice","pacing","sound","replay"].map(d=>[d,vote])),
});

it("never treats telemetry, repeated votes or missing judgments as independent acceptance",()=>{
  expect(tally(key,[ballot("a","A")]).status).toBe("awaiting-independent-ratings");
  expect(()=>tally(key,[ballot("a","A"),ballot("a","B")])).toThrow();
  expect(()=>tally(key,[{...ballot("a","A"),source:"automatic"}])).toThrow();
  expect(()=>tally(key,[{...ballot("a","A"),pair:"another"}])).toThrow();
  expect(tally(key,["a","b","c"].map(r=>ballot(r,"insufficient"))).status).toBe("insufficient");
  expect(tally(key,["a","b","c"].map(r=>ballot(r,"tie"))).dimensions.choice.tie).toBe(3);
});

function fixture() {
  const brief={ id:"test",prompt:"Move",watchFor:"Inspect change" };
  const policy = { seed:42,viewports:[["desktop",800,600]],tools:["playtestCandidate"],externalMedia:false,
    audio:"unavailable",concurrency:1 };
  const identity={ sourceHead:"f".repeat(40),sourceDirty:false,model:"fixture",effort:"xhigh",externalMedia:false,
    maxRepairRounds:2,timeoutMinutes:12,directionHash:null,caseHash:sha256Hex(canonicalJson(brief)),
    promptHash:sha256Hex(brief.prompt),reviewPolicy:policy };
  const item={
    ...identity,case:brief,measurementKind:"measured",inputHash:sha256Hex(canonicalJson(identity)),
    submittedPromptHash:identity.promptHash,usage:{provider:"fixture",modelId:"fixture"},repeatIndex:1,elapsedMs:10,
    status:"playable",artifact:digest,start:{engine:"example",skeleton:"blank"},milestones:[],
    evidence:{
      evidenceId:"case",seed:42,startSceneId:"main",artifactDigestHex:digest,testSuiteVersion:"1",
      verificationLevel:"gameplay_verified",gameplayMode:"generic-interactive",promotable:true,hookDetected:true,
      assertions:[{id:"representative_action_replayed",name:"move",viewportId:"desktop",mandatory:true,passed:true}],
      contactSheetPaths:[],consoleErrors:[],pageErrors:[],durationMs:10,createdAt:new Date().toISOString(),
      environments:[{viewportId:"desktop",viewportWidth:800,viewportHeight:600,browserName:"chromium",
        browserVersion:"1",webgl2Available:false,gpuBackend:"unknown",renderMode:"unknown"}],
      experienceProbe:{ action:"move",expected:"moved",desktop:[{type:"key",code:"Space"}],
        mobile:[{type:"tap",at:{target:"move"}}] },
      experienceReview:{version:1,seed:42,sceneId:"main",artifactDigestHex:digest,intentDigestHex:identity.promptHash,views:[{
        viewportId:"desktop",width:800,height:600,action:"move",expected:"moved",
        inputs:[{run:"primary",atMs:0,step:0,control:"Space"}],
        frames:["before","during","after"].map((role,index)=>({run:"primary",role,atMs:index-1,uncertaintyMs:1,
          path:"example.png",sha256Hex:digest,tick:index,phase:"playing",changedFraction:0,changes:[],events:[]})),
        audio:{status:"unavailable",tracks:[],windows:[]},
        findings:[{aspect:"audio",status:"insufficient",observation:"missing",suggestion:"check"}],
      }]},
    },
  };
  return item;
}

it("recognizes matched same-model reports and rejects drift in effort, budget, authorization and bindings",()=>{
  const a=fixture(), b=fixture();
  expect(matchPair(a,b)).toEqual([]);
  for(const patch of [{effort:"high"},{timeoutMinutes:17},{externalMedia:true},{sourceDirty:true},
    {model:"unexpected"},{inputHash:digest},{reviewPolicy:{...b.reviewPolicy,tools:["other"]}}])
    expect(matchPair(a,{...b,...patch}).length).toBeGreaterThan(0);
  b.evidence.experienceReview.seed++;
  expect(matchPair(a,b)).toContain("missing or unbound evidence");
});
