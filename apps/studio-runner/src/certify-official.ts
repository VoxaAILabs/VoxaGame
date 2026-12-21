// Run on an authorized Linux certifier with the pinned, sandboxed checker image.
import { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { OFFICIAL_CERT_DOMAIN, OfficialExecutionSchema, PlayManifestSchema, StudioBuildSchema } from "@pressmake/cloud-contract";
import { ControlHttp } from "./control-http.js";
import { stageFiles } from "./daemon.js";
import { linuxWorkers } from "./linux.js";

function required(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing " + name);
  return value;
}

// Ephemeral inner attestation keys have no authority over v1 receipts.
function ephemeral() {
  return generateKeyPairSync("ed25519").privateKey.export({format:"pem",type:"pkcs8"}).toString();
}

async function main() {
  const [, , releaseId, expectedManifest] = process.argv;
  if (process.platform !== "linux" || !releaseId || !expectedManifest) throw Error("Expected Linux, release ID and manifest digest");
  const http = new ControlHttp(required("STUDIO_ORIGIN"),required("PLAY_CERTIFIER_TOKEN"));
  const key = createPrivateKey(await readFile(required("PLAY_CERT_PRIVATE_KEY")));
  if (key.asymmetricKeyType!=="ed25519") throw Error("Expected Ed25519 signing key");
  const image = required("STUDIO_CHECK_IMAGE");
  const kid = required("PLAY_CERT_KID");
  const workers = linuxWorkers("",image,kid,ephemeral(),ephemeral());
  const signal = new AbortController().signal;
  for (const deviceProfile of ["desktop_pointer","touch_portrait"] as const) {
    const target = {releaseId,deviceProfile};
    const data = await http.call<Record<string,unknown>>("officialTarget",target,signal);
    const build = StudioBuildSchema.parse(data.build);
    const play = PlayManifestSchema.parse(data.play);
    if (data.manifestDigest!==expectedManifest || sha256Hex(JSON.stringify(data.play))!==expectedManifest ||
        play.releaseId!==releaseId || play.projectId!==build.projectId || play.artifactDigest!==build.artifactDigest ||
        build.kind!=="formal" || build.status!=="verified") throw Error("CHECK_BINDING_MISMATCH");
    const dir = await mkdtemp(join(tmpdir(),"voxa-official-"));
    try {
      const read = async (digest: string) => {
        const bytes = await http.call<Uint8Array>("readOfficialArtifact",{...target,manifestDigest:expectedManifest,digest},signal);
        if (sha256Hex(bytes)!==digest) throw Error("ARTIFACT_MISMATCH");
        return bytes;
      };
      await stageFiles(dir,play,read,signal);
      await read(play.splash.poster.digest);
      const certificationId = randomUUID();
      const result = await workers.check({dir,build,play,purpose:"play",profile:deviceProfile,
        jobId:certificationId,challenge:randomBytes(32).toString("base64url")},signal);
      if (!result || "reason" in result) {
        console.error(deviceProfile,result?.reason ?? "CHECK_UNAVAILABLE");
        process.exitCode=1;
        continue;
      }
      const claims = OfficialExecutionSchema.parse({
        certificationId,...target,projectId:build.projectId,buildId:build.buildId,title:data.title,
        artifactDigest:build.artifactDigest,manifestDigest:expectedManifest,purpose:"play",
        policyVersion:build.policyVersion,probePlanVersion:required("PLAY_PROBE_PLAN_VERSION"),
        runnerEnvironment:required("PLAY_RUNNER_ENVIRONMENT"),browserVersion:result.environment.browserVersion,
        toolchainDigest:result.toolchainDigest,outputDigest:result.outputDigest,kid,
        trustGeneration:Number(required("PLAY_TRUST_GENERATION")),checkedAt:result.check.checkedAt,
        expiresAt:new Date(Date.parse(result.check.checkedAt)+30*86400000).toISOString(),verdict:result.check.result,
      });
      const signature = sign(null,Buffer.from(OFFICIAL_CERT_DOMAIN+canonicalJson(claims)),key).toString("base64url");
      console.log(deviceProfile,await http.call("recordOfficial",{claims,signature},signal));
      if (claims.verdict!=="passed") process.exitCode=1;
    } finally { await rm(dir,{recursive:true,force:true}); }
  }
}
await main();
