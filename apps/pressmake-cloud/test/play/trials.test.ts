import type { PlayFeedPage } from "@pressmake/cloud-contract";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hashWithPepper, sha256Hex } from "../../src/auth/pkce.js";
import { resolveCloudConfig, trialPercent } from "../../src/env.js";
import type { FeatureRequest } from "../../src/feature-routes.js";
import { reserve, spacing, revokeIntegrity } from "../../src/play/trials.js";
import { createHarness, api, portal, seed } from "./seed.js";

let h: ReturnType<typeof createHarness>;
beforeEach(()=>{
  h=createHarness();
  h.clock.set(new Date());
  Object.assign(h.env,{UGC_TRIAL_PERCENT:"10",UGC_TRIAL_FEED_ENABLED:"1",UGC_STATIC_PUBLISH_ENABLED:"1",
    UGC_SANDBOX_HOST_PATTERN:"g-{releaseId}.ugc.example",UGC_REVIEW_VERSION:"review"});
});
afterEach(()=>{
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

// SQL fixtures isolate the allocator. The runner integration suite separately verifies real static signatures.
async function publish(n:number, opts:{owner?:string;graph?:number;cover?:number;template?:number;project?:number}={}) {
  const db=h.db.sqlite;
  const owner=opts.owner??"artist"+n;
  const project="draft"+(opts.project??n);
  const graph=await sha256Hex("graph"+(opts.graph??n));
  const cover=await sha256Hex("image"+n);
  const hash="a".repeat(64);
  const release="game"+String(n).padStart(8,"0");
  db.exec(`INSERT OR IGNORE INTO users(id,handle,display_name,created_at,updated_at) VALUES
      ('${owner}','${owner}','${owner}','now','now');
    INSERT OR IGNORE INTO studio_projects(project_id,owner_id,engine,created_at,updated_at)
      VALUES ('${project}','${owner}','phaser-2d','now','now');
    INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,base_revision,kind,stage,status,claimable_at)
      VALUES ('j${n}','${project}','${owner}','cmd${n}','digest',1,'build','built','succeeded','now');
    INSERT INTO studio_revisions SELECT '${project}',1,NULL,'j${n}','b','c','${hash}','a','f','now'
      WHERE NOT EXISTS (SELECT 1 FROM studio_revisions WHERE project_id='${project}');
    INSERT INTO studio_builds VALUES ('build${n}','${project}',1,'${hash}','compiler','lock','sdk','overlay',
      'config${n}','policy','${graph}','formal','sealed');
    INSERT INTO studio_static_attestations VALUES
      ('a${n}','${owner}','${project}',1,'build${n}','${hash}','${graph}','${hash}','sdk','scanner','policy','kid',
      datetime('now'),'passed','${"s".repeat(86)}','${await sha256Hex("c"+n)}','${await sha256Hex("s"+n)}');
    INSERT INTO publish_sessions(session_id,release_id,user_id,status,engine_id,serving_profile,entry,
      artifact_digest_hex,total_bytes,file_count,title,description,tags_json,visibility,project_key,
      client_ip_hash,quota_window_day,expires_at,created_at,studio_build_id,static_attestation_id,
      cover_required,cover_uploaded,cover_expected_sha256,cover_extension,cover_expected_bytes)
      VALUES ('s${n}','${release}','${owner}','open','phaser-2d','standard-static','index.html','${graph}',1,1,'Game','','[]','unlisted',
      '${project}','ip','day','2099-01-01','now','build${n}','a${n}',1,1,'${cover}','webp',1);
    UPDATE releases SET is_project_latest=0 WHERE project_key='${project}';
    INSERT INTO releases(release_id,author_id,title,title_lower,description,description_lower,tags_json,engine_id,
      serving_profile,entry,total_bytes,file_count,visibility,status,artifact_digest_hex,project_key,studio_build_id,
      static_attestation_id,cover_extension,cover_bytes,published_at,updated_at) VALUES
      ('${release}','${owner}','Game','game','','','[]','phaser-2d','standard-static','index.html',1,1,
      'unlisted','active','${graph}','${project}','build${n}','a${n}','webp',1,'now','now');
    INSERT INTO projects(project_id,author_id,project_key,slug,latest_release_id,created_at,updated_at,visibility)
      VALUES('${project}','${owner}','${project}','${project}','${release}','now','now','unlisted')
      ON CONFLICT(project_id) DO UPDATE SET latest_release_id=excluded.latest_release_id;
    INSERT INTO release_files VALUES('${release}','index.html',1,'${hash}','text/html');
    INSERT INTO ugc_publications VALUES('${release}','a${n}','${hash}',
      '{"releaseId":"${release}","artifactDigest":"${graph}","splash":{"poster":{"extension":"webp","digest":"${cover}"}},
        "files":[{"path":"index.html","bytes":1,"digest":"${hash}","mime":"text/html"}]}',
      '${cover}','Game','${owner}','review','approved',1,1);
    INSERT INTO ugc_distribution(release_id,device_profile) VALUES('${release}','desktop_pointer'),('${release}','touch_portrait');
    INSERT INTO trial_groups VALUES('${release}','cover${opts.cover??n}','template${opts.template??n}','${owner}');`);
  return release;
}

async function allocate(n:number, count=9, userId="player"+n, network=n) {
  const config=resolveCloudConfig(h.env);
  const viewerHash=await hashWithPepper(config.hashPepper,"trial_viewer",userId);
  const sessionId="session"+n;
  const request=new Request(api+"/feed",{headers:{cookie:"__Host-pm_play="+sessionId,"cf-connecting-ip":"10.0."+network+".2"}});
  const ctx={config,request,repository:h.db,now:h.clock.now} as FeatureRequest;
  for (let i=0;i<count;i++) h.db.sqlite.prepare("INSERT OR IGNORE INTO trial_credits VALUES(?,?,?,0)")
    .run(viewerHash,"project"+i,h.clock.now().toISOString());
  return reserve(ctx,{userId,sessionId,sessionHash:await sha256Hex(sessionId)},"batch","desktop_pointer");
}
function visible(id:string) {
  h.db.sqlite.prepare("UPDATE trial_slots SET visible_at=?,state='visible' WHERE allocation_id=?")
    .run(h.clock.now().toISOString(),id);
}
function settle(id:string,state:string,outage=0) {
  const db=h.db.sqlite;
  visible(id);
  db.prepare("UPDATE trial_slots SET state='clicked',outage=? WHERE allocation_id=?").run(outage,id);
  db.prepare("UPDATE trial_slots SET state='launch_consumed' WHERE allocation_id=?").run(id);
  db.prepare("UPDATE trial_slots SET state=? WHERE allocation_id=?").run(state,id);
}
it.each([["0",0],["1",99],["5",19],["10",9],["90",9],["-1",0],["bogus",0]] as const)
  ("requires prior confirmed credits at %s percent",async(raw,required)=>{
    await publish(1);
    Object.assign(h.env,{UGC_TRIAL_PERCENT:raw});
    expect(trialPercent()).toBe(0);
    if (!required) { expect(await allocate(1,110)).toBeNull(); return; }
    expect(spacing(trialPercent(raw))).toBe(required);
    expect(await allocate(1,required-1)).toBeNull();
    expect(await allocate(1,required)).toBeTruthy();
    expect(await allocate(2,required*2,"player1")).toBeNull();
  });

it("charges 5, 20 and 50 including in-flight reservations and waits for each last settlement",async()=>{
  await publish(1);
  let index=0;
  for (const limit of [5,20,50]) {
    const slots:string[]=[];
    while(index<limit) slots.push((await allocate(++index))!);
    expect(slots.every(Boolean)).toBe(true);
    expect(await allocate(100)).toBeNull();
    const last=slots.pop()!;
    for (const id of slots) settle(id,"settled");
    expect(await allocate(100)).toBeNull();
    settle(last,"settled");
  }
  expect(await allocate(101)).toBeNull();
  expect(h.db.sqlite.prepare("SELECT state FROM ugc_distribution WHERE device_profile='desktop_pointer'").get())
    .toEqual({state:"click_ranked"});
  expect(h.db.sqlite.prepare("SELECT * FROM play_profiles").all()).toEqual([]);
  expect(h.db.sqlite.prepare("SELECT * FROM official_certifications_v2").all()).toEqual([]);
});
it.each(["graph","cover","template"])("shares the wave across %s duplicates",async field=>{
  await publish(1);
  for(let i=1;i<=5;i++) expect(await allocate(i)).toBeTruthy();
  await publish(2,{[field]:1});
  expect(await allocate(6)).toBeNull();
});
it("limits authors and rotates among distinct clusters, excluding self-play",async()=>{
  await publish(1);
  expect(await allocate(1,9,"artist1")).toBeNull();
  await publish(2,{owner:"artist1"});
  await publish(3);
  for(let i=2;i<=3;i++) expect(await allocate(i)).toBeTruthy();
  expect(h.db.sqlite.prepare("SELECT project_id FROM trial_slots ORDER BY rowid").all())
    .toEqual([{project_id:"draft1"},{project_id:"draft3"}]);
  await allocate(4);
  expect(h.db.sqlite.prepare("SELECT 1 FROM trial_slots WHERE project_id='draft2'").all()).toEqual([]);
});
it("excludes correlated incidents, pauses two independent faults and carries cooldown to a replacement",async()=>{
  const id=await publish(1);
  const state=()=>h.db.sqlite.prepare("SELECT state FROM ugc_distribution WHERE release_id=? AND device_profile='desktop_pointer'").get(id);
  settle((await allocate(1))!,"timeout");
  settle((await allocate(2,9,"player2",1))!,"timeout");
  settle((await allocate(3))!,"timeout",1);
  settle((await allocate(4))!,"resource_error");
  expect(state()).toEqual({state:"trial"});
  settle((await allocate(5))!,"timeout");
  expect(state()).toEqual({state:"suppressed"});
  expect(h.db.sqlite.prepare("SELECT state FROM ugc_distribution WHERE device_profile='touch_portrait'").get()).toEqual({state:"share_only"});
  await publish(2,{owner:"artist1",project:1});
  expect(await allocate(6)).toBeNull();
  h.clock.advanceSeconds(8*86400);
  expect(await allocate(7)).toBeTruthy();
});

it("revokes immediately on server-confirmed integrity failure",async()=>{
  const release=await publish(1);
  await allocate(1);
  await revokeIntegrity(h.db,release,h.clock.now());
  expect(h.db.sqlite.prepare("SELECT DISTINCT state FROM ugc_distribution").all()).toEqual([{state:"revoked"}]);
});
it("counts only authenticated seen observations once across pages and replay",async()=>{
  for(let i=1;i<=10;i++) await seed(h,i);
  const db=h.db.sqlite;
  db.exec("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES('observer','observer','Observer','now','now')");
  db.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
    VALUES (?,'observer','web','2099-01-01T00:00:00Z','now','now')`).run(await sha256Hex("web"));
  const headers={origin:portal,cookie:"__Host-pm_play=test; __Host-pm_session=web","content-type":"application/json"};
  const feed=await h.fetch(api+"/feed?profile=touch_portrait&v=2&limit=10",{headers});
  const {data}=await feed.json() as {data:PlayFeedPage};
  const observations=data.cards.map(({candidateId,ticket,projectIdentity,releaseId},i)=>({
    candidateId,ticket,projectIdentity,releaseId,seq:1,seen:i<9,activeMs:0,replayCount:0,completed:false}));
  for(let i=0;i<2;i++) expect((await h.fetch(api+"/observations",{headers,method:"POST",
    body:JSON.stringify({batchId:data.batchId,sessionId:"test",observations})})).ok).toBe(true);
  expect(db.prepare("SELECT count(*) AS n FROM trial_credits").get()).toEqual({n:9});
});
it("rejects a rate-limited launch before static proof or object reads",async()=>{
  const db=h.db.sqlite;
  const key=await hashWithPepper(h.env.SECRET_HASH_PEPPER!,"trial_ip","127.0.0.1");
  db.prepare("INSERT INTO quota_counters VALUES(?,'ugc_launch',?,120,'now')").run(key,h.clock.now().toISOString().slice(0,13));
  const reads=vi.spyOn(h.bucket,"list");
  const sql=vi.spyOn(h.db,"prepare");
  const response=await h.fetch(portal+"/ugc/launch/game00000001",{method:"POST",headers:{origin:portal,
    "content-type":"application/x-www-form-urlencoded","sec-fetch-site":"same-origin","sec-fetch-dest":"document",
    "sec-fetch-user":"?1","content-length":"8"},body:"ticket=x"});
  expect(response.ok).toBe(false);
  expect(sql.mock.calls.some(([q])=>q.includes("ugc_launch")||q.includes("quota_counters"))).toBe(true);
  expect(sql.mock.calls.some(([q])=>q.includes("ugc_live_publications"))).toBe(false);
  expect(reads).not.toHaveBeenCalled();
});

it("never allocates trial poster impressions on recycled includeSeen=1 feed requests", async () => {
  await publish(1);
  await seed(h, 2, { device: "desktop_pointer", manifest: {
    inputCapabilities: [{ devices: ["keyboard" as const, "pointer" as const], touchPoints: 0, gestures: [] }],
  } });
  const db = h.db.sqlite;
  db.exec("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES('player9','player9','Player 9','now','now')");
  db.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
    VALUES (?,'player9','web','2099-01-01T00:00:00Z','now','now')`).run(await sha256Hex("web9"));
  const config = resolveCloudConfig(h.env);
  const viewerHash = await hashWithPepper(config.hashPepper, "trial_viewer", "player9");
  for (let i = 0; i < 10; i += 1) {
    db.prepare("INSERT OR IGNORE INTO trial_credits VALUES(?,?,?,0)")
      .run(viewerHash, "credit_proj_" + i, h.clock.now().toISOString());
  }
  const headers = { cookie: "__Host-pm_play=recycled_sess; __Host-pm_session=web9" };
  const res = await h.fetch(api + "/feed?profile=desktop_pointer&v=2&includeSeen=1", { headers });
  expect(res.status).toBe(200);
  const { data } = await res.json() as { data: PlayFeedPage };
  expect(data.cards.length).toBeGreaterThan(0);
  expect(data.cards.every(c => c.kind === "signed_autoplay")).toBe(true);
  expect(db.prepare("SELECT count(*) AS n FROM trial_allocations").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) AS n FROM trial_slots").get()).toEqual({ n: 0 });
});

it("awards zero trial-spacing credits from recycled v2 observations and rejects downgraded tickets", async () => {
  const desktopManifest = {
    inputCapabilities: [{ devices: ["keyboard" as const, "pointer" as const], touchPoints: 0, gestures: [] }],
  };
  await publish(1);
  for (let i = 2; i <= 10; i += 1) {
    await seed(h, i, { device: "desktop_pointer", manifest: desktopManifest });
  }
  const db = h.db.sqlite;
  db.exec("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES('player10','player10','Player 10','now','now')");
  db.prepare(`INSERT INTO sessions(token_hash,user_id,session_type,expires_at,created_at,last_seen_at)
    VALUES (?,'player10','web','2099-01-01T00:00:00Z','now','now')`).run(await sha256Hex("web10"));
  const headers = {
    origin: portal,
    cookie: "__Host-pm_play=recycled_credits; __Host-pm_session=web10",
    "content-type": "application/json",
  };

  // Mark all 9 games seen under v1 (0 trial credits).
  const v1Res = await h.fetch(api + "/feed?profile=desktop_pointer&limit=9", { headers });
  const v1Page = (await v1Res.json() as { data: PlayFeedPage }).data;
  expect(v1Page.cards).toHaveLength(9);
  const v1Obs = v1Page.cards.map(({ candidateId, ticket, projectIdentity, releaseId }) => ({
    candidateId, ticket, projectIdentity, releaseId, seq: 1, seen: true, activeMs: 0, replayCount: 0, completed: false,
  }));
  expect((await h.fetch(api + "/observations", {
    headers, method: "POST", body: JSON.stringify({ batchId: v1Page.batchId, sessionId: "recycled_credits", observations: v1Obs }),
  })).status).toBe(200);
  expect(db.prepare("SELECT count(*) AS n FROM trial_credits").get()).toEqual({ n: 0 });

  // Replay all 9 games via v=2&includeSeen=1: tickets are cryptographically marked "v2r.".
  const recycledRes = await h.fetch(api + "/feed?profile=desktop_pointer&v=2&includeSeen=1&limit=9", { headers });
  const recycledPage = (await recycledRes.json() as { data: PlayFeedPage }).data;
  expect(recycledPage.cards).toHaveLength(9);
  expect(recycledPage.cards.every(c => c.ticket.startsWith("v2r."))).toBe(true);

  // Attempting to strip the recycled domain marker ("v2r." -> "v2.") MUST fail HMAC verification with 403.
  const tamperedTicket = "v2." + recycledPage.cards[0]!.ticket.slice(4);
  expect((await h.fetch(api + "/observations", {
    headers, method: "POST",
    body: JSON.stringify({
      batchId: recycledPage.batchId,
      sessionId: "recycled_credits",
      observations: [{
        candidateId: recycledPage.cards[0]!.candidateId,
        releaseId: recycledPage.cards[0]!.releaseId,
        projectIdentity: recycledPage.cards[0]!.projectIdentity,
        ticket: tamperedTicket,
        seq: 2, seen: true, activeMs: 0, replayCount: 0, completed: false,
      }],
    }),
  })).status).toBe(403);

  // Valid recycled v2 observations (seq=2) are accepted by play_sessions but award ZERO trial_credits!
  const recycledObs = recycledPage.cards.map(({ candidateId, ticket, projectIdentity, releaseId }) => ({
    candidateId, ticket, projectIdentity, releaseId, seq: 2, seen: true, activeMs: 0, replayCount: 0, completed: false,
  }));
  expect(await (await h.fetch(api + "/observations", {
    headers, method: "POST",
    body: JSON.stringify({ batchId: recycledPage.batchId, sessionId: "recycled_credits", observations: recycledObs }),
  })).json()).toMatchObject({ data: { accepted: 9, views: 0 } });
  expect(db.prepare("SELECT count(*) AS n FROM trial_credits").get()).toEqual({ n: 0 });

  // A subsequent normal v=2 feed request MUST NOT allocate any trial slot from recycled impressions.
  await seed(h, 11, { device: "desktop_pointer", manifest: desktopManifest });
  const nextNormal = await h.fetch(api + "/feed?profile=desktop_pointer&v=2", { headers });
  expect(nextNormal.status).toBe(200);
  expect(db.prepare("SELECT count(*) AS n FROM trial_slots").get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) AS n FROM trial_allocations").get()).toEqual({ n: 0 });
});
