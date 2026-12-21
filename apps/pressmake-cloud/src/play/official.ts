import {
  OFFICIAL_PERMIT_DOMAIN, OfficialPermitSchema, PlayManifestSchema, StudioBuildSchema,
  type OfficialExecution,
} from "@pressmake/cloud-contract";
import { bytesToBase64Url, generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import type { FeatureServices } from "../feature-routes.js";
import { releaseCoverKey, releaseFileKey } from "../storage/r2-store.js";
import { digest, encode, parse, record, requireStudio } from "../studio/core.js";
import { readVerified } from "../studio/sources.js";
import { FILE_GRAPH, intact } from "./catalog.js";
import { decode, message, verifyExecution, verifyOfficial, type Evidence } from "./official-proof.js";

// A v2 target always starts from a published signed build with independent boot evidence.
// No arbitrary tenant paths or source objects are exposed to a certifier.
async function target(ctx: FeatureServices, env: CloudWorkerEnv, releaseId: string, device: string) {
  const row = await ctx.repository.prepare(`SELECT b.*,r.title,f.declarations_json,f.manifest_digest,r.cover_bytes
    FROM play_public_builds v JOIN play_profiles f USING(release_id,artifact_digest)
    JOIN releases r USING(release_id) JOIN studio_builds b ON b.build_id=v.build_id
    JOIN play_profile_checks d ON d.release_id=v.release_id AND d.artifact_digest=v.artifact_digest
    WHERE v.release_id=? AND d.device_profile=? AND v.policy_version=?
      AND b.project_id=r.project_key AND r.channel='signed'
      AND r.entry=json_extract(f.declarations_json,'$.entry') AND r.engine_id=json_extract(f.declarations_json,'$.engine')
      AND r.cover_extension=json_extract(f.declarations_json,'$.splash.poster.extension')
      AND f.eligibility NOT IN ('revoked','rejected')
      AND d.eligibility NOT IN ('revoked','rejected') AND ${FILE_GRAPH}
      AND NOT EXISTS (SELECT 1 FROM official_revocations_v2 WHERE scope='release' AND target=v.release_id)
      AND NOT EXISTS (SELECT 1 FROM official_blocked_v2 x WHERE x.release_id=v.release_id AND x.device_profile=d.device_profile)`)
    .bind(releaseId,device,env.STUDIO_POLICY_VERSION ?? "").first();
  requireStudio(row,"CHECK_REQUIRED",403);
  const {title,declarations_json,manifest_digest,cover_bytes,...fields} = row;
  const build = parse(StudioBuildSchema,record(fields));
  const play = parse(PlayManifestSchema,JSON.parse(String(declarations_json)));
  requireStudio(typeof title === "string" && /^[ -~·]+$/.test(title) &&
    JSON.parse(ctx.config.official.projects)[build.projectId] === title &&
    play.projectId===build.projectId && play.releaseId===releaseId && play.artifactDigest===build.artifactDigest &&
    play.runtimeVersion===build.runtimeVersion && await sha256Hex(String(declarations_json))===manifest_digest,
    "CHECK_REQUIRED",403);
  return {build,play,title,manifestDigest:String(manifest_digest),coverBytes:Number(cover_bytes)};
}

async function issue(ctx: FeatureServices, env: CloudWorkerEnv, cert: OfficialExecution, proof: Evidence) {
  const now = +ctx.now();
  const permit = parse(OfficialPermitSchema,{
    permitId: generateOpaqueId("permit"), certificationId: cert.certificationId, certificationDigest: await digest(proof),
    issuedAt:new Date(now).toISOString(), expiresAt:new Date(Math.min(now+86400000,Date.parse(cert.expiresAt))).toISOString(),
    kid:env.PLAY_PERMIT_KID,
  });
  requireStudio(env.PLAY_PERMIT_PRIVATE_KEY,"CHECK_REQUIRED",403);
  const key = await crypto.subtle.importKey("pkcs8",decode(env.PLAY_PERMIT_PRIVATE_KEY),"Ed25519",false,["sign"]);
  const signature = bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("Ed25519",key,message(OFFICIAL_PERMIT_DOMAIN,permit))));
  const claims = encode(permit);
  requireStudio(await verifyOfficial(ctx.config.official,proof,{claims,signature},now),"CHECK_REQUIRED",403);
  return ctx.repository.prepare("INSERT INTO official_distribution_permits_v2(claims,signature) VALUES (?,?)").bind(claims,signature);
}

async function authorize(ctx: FeatureServices, env: CloudWorkerEnv, proof: Evidence, initial: boolean) {
  const cert = await verifyExecution(ctx.config.official,proof,+ctx.now());
  requireStudio(cert && !await ctx.repository.prepare(`SELECT 1 FROM official_revocations_v2 WHERE
    (scope='kid' AND target=?) OR (scope='certification' AND target=?)`).bind(cert.kid,cert.certificationId).first(),
    "CHECK_REQUIRED",403);
  const {build,play,title,manifestDigest,coverBytes} = await target(ctx,env,cert.releaseId,cert.deviceProfile);
  requireStudio(build.buildId===cert.buildId && title===cert.title && play.projectId===cert.projectId &&
    play.artifactDigest===cert.artifactDigest && manifestDigest===cert.manifestDigest &&
    (cert.verdict==="failed" || await intact(ctx,{manifest:play,coverBytes})), "CHECK_REQUIRED",403);
  const writes = initial ? [ctx.repository.prepare(
    "INSERT INTO official_certifications_v2(claims,signature) VALUES (?,?)").bind(proof.claims,proof.signature)] : [];
  if (cert.verdict==="passed") writes.push(await issue(ctx,env,cert,proof));
  await ctx.repository.batch(writes);
  return {certificationId: cert.certificationId, verdict: cert.verdict};
}

export async function refreshOfficial(ctx: FeatureServices, env: CloudWorkerEnv, id?: string) {
  if (!env.PLAY_PERMIT_PRIVATE_KEY) return 0;
  const now = ctx.now().toISOString();
  const rows = await ctx.repository.prepare(`SELECT c.claims,c.signature FROM official_certifications_v2 c
    JOIN play_public_builds v USING(release_id,artifact_digest,build_id)
    WHERE c.verdict='passed' AND julianday(c.expires_at)>julianday(?1)
      AND NOT EXISTS (SELECT 1 FROM official_certifications_v2 n WHERE n.release_id=c.release_id
        AND n.device_profile=c.device_profile AND n.rowid<>c.rowid AND julianday(n.checked_at)>=julianday(c.checked_at))
      AND (c.certification_id=?2 OR (?2 IS NULL AND NOT EXISTS (
        SELECT 1 FROM official_distribution_permits_v2 g WHERE g.certification_id=c.certification_id AND
          julianday(g.expires_at)>=min(julianday(?1,'+6 hours'),julianday(c.expires_at)))))
    ORDER BY c.checked_at LIMIT 64`).bind(now,id ?? null).all<Evidence>();
  let refreshed = 0;
  for (const proof of rows.results) {
    try { await authorize(ctx,env,proof,false); refreshed++; }
    catch { console.warn(JSON.stringify({event:"official_permit_denied",certificationId:JSON.parse(proof.claims).certificationId})); }
  }
  return refreshed;
}

export async function officialAction(ctx: FeatureServices, env: CloudWorkerEnv, action: string, body: Record<string,unknown>): Promise<unknown> {
  if (action==="refreshOfficial") return refreshOfficial(ctx,env,typeof body.certificationId==="string" ? body.certificationId : undefined);
  if (action==="recordOfficial") {
    requireStudio(typeof body.signature==="string");
    return authorize(ctx,env,{claims:encode(body.claims),signature:body.signature},true);
  }
  const item = await target(ctx,env,String(body.releaseId),String(body.deviceProfile));
  if (action==="officialTarget") {
    requireStudio(await intact(ctx,{manifest:item.play,coverBytes:item.coverBytes}),"CHECK_REQUIRED",403);
    return item;
  }
  requireStudio(action==="readOfficialArtifact" && body.manifestDigest===item.manifestDigest);
  const {play,coverBytes} = item;
  const file = play.files.find(f=>f.digest===body.digest);
  const poster = play.splash.poster;
  requireStudio(file || poster.digest===body.digest,"PROJECT_FORBIDDEN",404);
  const bytes = await readVerified({...ctx,ownerId:item.build.projectId},
    file ? releaseFileKey(play.releaseId,file.path) : releaseCoverKey(play.releaseId,poster.extension),
    file?.digest ?? poster.digest,file?.bytes ?? coverBytes);
  return new Response(new Uint8Array(bytes),{headers:{"cache-control":"no-store","content-type":"application/octet-stream"}});
}
