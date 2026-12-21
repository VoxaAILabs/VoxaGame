import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { createHarness, seed } from "../play/seed.js";

let h: ReturnType<typeof createHarness>;
afterEach(() => {
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

it("upgrades live signed rows atomically and accepts old column lists after cutover", async () => {
  h = createHarness("0009_play_profile_checks_and_renewal.sql");
  const db = h.db.sqlite;
  db.exec("PRAGMA recursive_triggers=ON");
  const before = await seed(h, 1);
  const signed = () => db.prepare("SELECT * FROM play_valid_attestations WHERE release_id=?").all(before.id);
  const rows = signed();
  expect(rows).toHaveLength(1);
  db.exec("BEGIN IMMEDIATE");
  db.exec(readFileSync(new URL("../../migrations/0010_ugc_static_publish_and_distribution.sql", import.meta.url), "utf8"));
  db.exec("COMMIT");
  expect(signed()).toEqual(rows);
  await seed(h, 2);
  expect(db.prepare("SELECT channel FROM releases").all()).toEqual([{channel:"signed"},{channel:"signed"}]);
  db.exec(`INSERT INTO publish_sessions(session_id,release_id,user_id,status,engine_id,serving_profile,entry,
    artifact_digest_hex,total_bytes,file_count,title,description,tags_json,visibility,client_ip_hash,
    quota_window_day,expires_at,created_at,studio_build_id,studio_check_id)
    SELECT 'signed','signedId',author_id,'open',engine_id,serving_profile,entry,artifact_digest_hex,
      total_bytes,file_count,title,description,tags_json,visibility,'ip','day','2099-01-01','now',
      studio_build_id,studio_check_id FROM releases WHERE studio_build_id='build1';
    INSERT INTO publish_sessions(session_id,release_id,user_id,status,engine_id,serving_profile,entry,
      artifact_digest_hex,total_bytes,file_count,title,description,tags_json,visibility,client_ip_hash,
      quota_window_day,expires_at,created_at) SELECT 'old','legacyId',user_id,'open',engine_id,serving_profile,
      entry,artifact_digest_hex,total_bytes,file_count,title,description,tags_json,visibility,'ip','day',
      '2099-01-01','now' FROM publish_sessions;
    UPDATE publish_sessions SET status='committed';`);
  expect(db.prepare("SELECT channel FROM publish_sessions ORDER BY channel").all())
    .toEqual([{channel:"legacy"},{channel:"signed"}]);
  for (const table of ["publish_sessions","releases"]) {
    for (const change of ["studio_build_id=NULL,studio_check_id=NULL","studio_check_id=NULL",
      "studio_check_id='check1'", "studio_check_id='boot2'", "channel='legacy'", "artifact_digest_hex='bad'"]) {
      expect(() => db.exec(`UPDATE ${table} SET ${change} WHERE channel='signed'`), change).toThrow();
    }
  }
  db.exec("UPDATE studio_builds SET status='rejected' WHERE build_id='build1'");
  db.exec(`UPDATE releases SET title='Rename',visibility='unlisted' WHERE studio_build_id='build1'`);
  expect(() => db.exec("UPDATE releases SET visibility='public' WHERE studio_build_id='build1'")).toThrow(/binding/);
  db.exec("UPDATE releases SET status='taken_down' WHERE studio_build_id='build1'");
  expect(() => db.exec("UPDATE releases SET status='active' WHERE studio_build_id='build1'")).toThrow(/binding/);
});

it("rejects cross-tenant evidence, rejected builds, fake boots, expired sessions and binding swaps", () => {
  h = createHarness();
  const db = h.db.sqlite;
  const hash = "a".repeat(64);
  db.exec(`PRAGMA recursive_triggers=ON;
    INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES
      ('alice','alice','Alice','now','now'),('bob','bob','Bob','now','now');
    INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at)
      VALUES ('draft','alice','phaser-2d','now','now');
    INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,base_revision,kind,stage,status,claimable_at)
      VALUES ('j','draft','alice','cmd','digest',1,'build','built','succeeded','now');
    INSERT INTO studio_revisions VALUES ('draft',1,NULL,'j','b','c','${hash}','a','f','now');
    INSERT INTO studio_builds VALUES ('build','draft',1,'${hash}','compiler','lock','sdk','overlay',
      'config','policy','${hash}','formal','sealed');`);
  const proof = db.prepare(`INSERT OR REPLACE INTO studio_static_attestations VALUES
    (?,?,'draft',1,'build',?,?,?,'sdk','scanner','policy','kid',datetime('now'),?,?,?,?)`);
  const insert = (name: string, user = "alice", result = "passed") =>
    proof.run(name, user, hash, hash, hash, result, "s".repeat(86), name.repeat(64), name.repeat(64));
  expect(() => insert("x", "bob")).toThrow();
  insert("r", "alice", "rejected");
  insert("a");
  expect(() => insert("a")).toThrow();
  expect(() => db.exec("DELETE FROM studio_static_attestations")).toThrow(/append-only/);
  expect(() => db.exec("UPDATE studio_static_attestations SET result='passed'")).toThrow(/append-only/);
  const session = db.prepare(`INSERT INTO publish_sessions(session_id,release_id,user_id,status,engine_id,
    serving_profile,entry,artifact_digest_hex,total_bytes,file_count,title,description,tags_json,visibility,project_key,
    client_ip_hash,quota_window_day,expires_at,created_at,studio_build_id,studio_check_id,static_attestation_id,
    cover_required,cover_uploaded,cover_expected_sha256,cover_extension,cover_expected_bytes)
    VALUES ('s','rel',?,'open','phaser-2d','standard-static','index.html',?,1,1,'title','','[]','unlisted',?,
      'ip','day',?,'now','build',?,?,1,1,?,'webp',1)`);
  const open = (proof: string | null, user = "alice", project = "draft", check: string | null = null) =>
    session.run(user, hash, project, "2000-01-01", check, proof, hash);
  expect(() => open("r")).toThrow(/binding/);
  expect(() => open("a","bob")).toThrow(/binding/);
  expect(() => open("a","alice","other")).toThrow(/binding/);
  expect(() => open("a","alice","draft","fake")).toThrow(/binding/);
  expect(() => open(null)).toThrow(/binding/);
  const release = () => db.exec(`INSERT INTO releases(release_id,author_id,title,title_lower,description,
    description_lower,tags_json,engine_id,serving_profile,entry,total_bytes,file_count,visibility,status,
    artifact_digest_hex,project_key,studio_build_id,static_attestation_id,cover_extension,cover_bytes,published_at,updated_at)
    VALUES ('rel','alice','title','title','','','[]','phaser-2d','standard-static','index.html',1,1,
      'unlisted','active','${hash}','draft','build','a','webp',1,'now','now')`);
  expect(release).toThrow(/binding/);
  open("a");
  expect(release).toThrow(/binding/);
  expect(db.prepare("SELECT channel FROM publish_sessions").get()).toEqual({channel:"static"});
  for (const change of ["user_id='bob'","studio_check_id='bad'","studio_build_id=NULL",
    "static_attestation_id=NULL", "static_attestation_id='r'", "channel='signed'", "status='committed'",
    "visibility='public'", "allow_remix=1","title='other'","project_key='wrong'","expires_at='2099-01-01'"]) {
    expect(() => db.exec("UPDATE publish_sessions SET " + change), change).toThrow();
  }
  db.exec("UPDATE studio_builds SET status='rejected'");
  expect(() => insert("z")).toThrow(/attestation/);
  expect(db.prepare("SELECT * FROM studio_valid_static").all()).toEqual([]);
  db.exec("UPDATE publish_sessions SET status='aborted'");
});

it("upgrades an active lease even when the original device pass has just expired",async()=>{
  h=createHarness("0010_ugc_static_publish_and_distribution.sql");
  const db=h.db.sqlite;
  const expires=Date.now()+1000;
  await seed(h,1,{expires:new Date(expires).toISOString()});
  db.exec(`UPDATE play_profile_checks SET lease_owner='old',generation=1,
    lease_until=strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 minutes')`);
  await new Promise(resolve=>setTimeout(resolve,expires-Date.now()+10));
  db.exec("BEGIN IMMEDIATE");
  db.exec(readFileSync(new URL("../../migrations/0011_play_trials_official.sql",import.meta.url),"utf8"));
  db.exec("COMMIT");
  expect(db.prepare("SELECT eligibility,lease_owner,claimed_at=updated_at AS fenced FROM play_profile_checks").get())
    .toEqual({eligibility:"pending",lease_owner:"old",fenced:1});
});
