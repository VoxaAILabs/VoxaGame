// Used by disposable Node app-server fixtures. Derive the named grants from
// the CLI arguments independently of the later thread/start or fork request.
const profile = "pressmake-workspace";
const overrides = process.argv.slice(2);
const fsTable = overrides.find(arg => arg.startsWith("permissions." + profile + ".filesystem="));
export const startup = !fsTable ? {} : {
  default_permissions: overrides.includes('default_permissions="pressmake-workspace"') ? profile : null,
  project_doc_max_bytes: overrides.includes("project_doc_max_bytes=0") ? 0 : null,
  permissions: { [profile]: {
    filesystem: JSON.parse(fsTable.slice(fsTable.indexOf("=") + 1).replace(/"="(none|read|write)"/g, '":"$1"')),
    network: { enabled: overrides.includes("permissions." + profile + ".network.enabled=true") },
  } },
};
export function probe(params) {
  const files = startup.permissions?.[params.permissionProfile]?.filesystem;
  return !("sandboxPolicy" in params) && params.permissionProfile === profile && files?.[params.cwd] === "write" && files[process.env.TMPDIR] === "write" &&
    params.env.TMPDIR === process.env.TMPDIR && params.env.PM_PROBE_CWD === params.cwd &&
    Boolean(params.env.PM_CANARY) === (files[":root"] === "none");
}

export function probeResult(params) {
  return probe(params) ? { exitCode: 0, stdout: "pm-ok\n" } : { exitCode: 1, stdout: "" };
}
