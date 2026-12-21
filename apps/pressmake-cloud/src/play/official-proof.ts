import {
  OFFICIAL_CERT_DOMAIN, OFFICIAL_PERMIT_DOMAIN, OfficialExecutionSchema, OfficialPermitSchema,
  type OfficialExecution,
} from "@pressmake/cloud-contract";
import { bytesToBase64Url } from "../auth/pkce.js";
import type { ResolvedCloudConfig } from "../env.js";
import { digest, encode } from "../studio/core.js";

type Keys = ResolvedCloudConfig["official"];
export interface Evidence { claims: string; signature: string }
export const message = (domain: string, claims: unknown) => new TextEncoder().encode(domain + encode(claims));

export function decode(value: string) {
  const data = Uint8Array.from(atob(value.replaceAll("-","+").replaceAll("_","/")), ch => ch.charCodeAt(0));
  if (bytesToBase64Url(data) !== value) throw Error("Invalid signing material");
  return data;
}

async function authentic(raw: string, domain: string, claims: unknown, signature: string) {
  const key = await crypto.subtle.importKey("raw", decode(raw), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, decode(signature), message(domain, claims));
}

function valid(now: number, start: string, end: string, days: number) {
  return Date.parse(start)<=now && now<Date.parse(end) && Date.parse(end)-Date.parse(start)<=86400000*days;
}

export async function verifyExecution(keys: Keys, proof: Evidence, now: number): Promise<OfficialExecution | null> {
  try {
    const c = OfficialExecutionSchema.parse(JSON.parse(proof.claims));
    const root = JSON.parse(keys.certKeys)[c.kid];
    if (!root || JSON.parse(keys.projects)[c.projectId] !== c.title ||
        c.runnerEnvironment !== root.runnerEnvironment || c.trustGeneration !== root.trustGeneration ||
        c.toolchainDigest !== root.toolchainDigest || c.probePlanVersion !== root.probePlanVersion ||
        c.policyVersion !== root.policyVersion || c.browserVersion !== root.browserVersion ||
        !valid(now,c.checkedAt,c.expiresAt,30) ||
        !await authentic(root.key, OFFICIAL_CERT_DOMAIN, c, proof.signature)) return null;
    return c;
  } catch { return null; }
}

export async function verifyOfficial(keys: Keys, proof: Evidence, permit: Evidence, now: number) {
  try {
    const c = await verifyExecution(keys, proof, now);
    const p = OfficialPermitSchema.parse(JSON.parse(permit.claims));
    const raw = JSON.parse(keys.permitKeys)[p.kid];
    if (c?.verdict !== "passed" || p.certificationId !== c.certificationId ||
        p.certificationDigest !== await digest(proof) || Date.parse(p.issuedAt)<Date.parse(c.checkedAt) ||
        Date.parse(p.expiresAt)>Date.parse(c.expiresAt) || !valid(now,p.issuedAt,p.expiresAt,1) ||
        Object.values<{key:string}>(JSON.parse(keys.certKeys)).some(k => k.key === raw) ||
        !await authentic(raw, OFFICIAL_PERMIT_DOMAIN, p, permit.signature)) return null;
    return c;
  } catch { return null; }
}
