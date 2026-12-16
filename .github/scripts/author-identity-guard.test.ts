import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const WORKFLOW_PATH = path.resolve(
  process.cwd(),
  ".github/workflows/author-identity-guard.yml",
);

const EXPECTED_NAME = "oldold-King";
const EXPECTED_EMAIL = "kang953741@gmail.com";

function extractIdentityGuardBashScript(): string {
  const raw = readFileSync(WORKFLOW_PATH, "utf8");
  const lines = raw.split(/\r?\n/);
  const stepIdx = lines.findIndex((line) =>
    line.includes("name: Validate author & committer identity"),
  );
  if (stepIdx < 0) {
    throw new Error("Could not find 'Validate author & committer identity' step in workflow");
  }
  const runIdx = lines.findIndex((line, idx) => idx > stepIdx && /^\s*run:\s*\|\s*$/.test(line));
  if (runIdx < 0) {
    throw new Error("Could not find 'run: |' block for identity guard step");
  }
  const runIndent = lines[runIdx]!.match(/^(\s*)/)![1]!.length;
  const scriptLines: string[] = [];
  let blockIndent: number | null = null;
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") {
      scriptLines.push("");
      continue;
    }
    const indent = line.match(/^(\s*)/)![1]!.length;
    if (indent <= runIndent) break;
    if (blockIndent === null) blockIndent = indent;
    scriptLines.push(line.slice(Math.min(blockIndent, indent)));
  }
  const script = scriptLines.join("\n").trim();
  if (!script) {
    throw new Error("Extracted empty bash script from author-identity-guard.yml");
  }
  return script;
}

interface CommitSpec {
  readonly file: string;
  readonly content: string;
  readonly message: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
}

describe("author-identity-guard.yml bash script", () => {
  const tempDirs: string[] = [];
  const guardScript = extractIdentityGuardBashScript();

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function initTempRepo(): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "voxa-id-guard-"));
    tempDirs.push(dir);
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", EXPECTED_NAME], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", EXPECTED_EMAIL], { cwd: dir, stdio: "pipe" });
    return dir;
  }

  function makeCommit(repoDir: string, spec: CommitSpec): string {
    writeFileSync(path.join(repoDir, spec.file), spec.content, "utf8");
    execFileSync("git", ["add", spec.file], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["commit", "-F", "-"], {
      cwd: repoDir,
      stdio: "pipe",
      input: spec.message,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: spec.authorName,
        GIT_AUTHOR_EMAIL: spec.authorEmail,
        GIT_COMMITTER_NAME: spec.committerName,
        GIT_COMMITTER_EMAIL: spec.committerEmail,
      },
    });
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
  }

  function runGuard(
    repoDir: string,
    env: {
      EVENT_NAME: "pull_request" | "push";
      GITHUB_REF?: string;
      BASE_SHA?: string;
      HEAD_SHA?: string;
      BEFORE_SHA?: string;
      AFTER_SHA?: string;
    },
  ) {
    const childEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? os.tmpdir(),
      EVENT_NAME: env.EVENT_NAME,
      BASE_SHA: env.BASE_SHA ?? "",
      HEAD_SHA: env.HEAD_SHA ?? "",
      BEFORE_SHA: env.BEFORE_SHA ?? "",
      AFTER_SHA: env.AFTER_SHA ?? "",
    };
    if (env.GITHUB_REF !== undefined) {
      childEnv.GITHUB_REF = env.GITHUB_REF;
    }
    return spawnSync("bash", ["-c", guardScript], {
      cwd: repoDir,
      encoding: "utf8",
      env: childEnv,
    });
  }

  it("passes personal author + committer on both pull_request and push to main", () => {
    const repo = initTempRepo();
    const base = makeCommit(repo, {
      file: "a.txt",
      content: "base\n",
      message: "chore: initial base",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });
    const head = makeCommit(repo, {
      file: "b.txt",
      content: "change\n",
      message: "feat: personal commit",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });

    const prRes = runGuard(repo, {
      EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/42/merge",
      BASE_SHA: base,
      HEAD_SHA: head,
    });
    expect(prRes.status, prRes.stderr + prRes.stdout).toBe(0);
    expect(prRes.stdout).toContain("satisfy the repository identity policy");

    const pushRes = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: base,
      AFTER_SHA: head,
    });
    expect(pushRes.status, pushRes.stderr + pushRes.stdout).toBe(0);
    expect(pushRes.stdout).toContain("satisfy the repository identity policy");
  });

  it("allows exact GitHub <noreply@github.com> committer ONLY on push to refs/heads/main", () => {
    const repo = initTempRepo();
    const base = makeCommit(repo, {
      file: "a.txt",
      content: "base\n",
      message: "chore: base",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });
    const squash = makeCommit(repo, {
      file: "release.txt",
      content: "0.2.2\n",
      message: "chore(release): squash merged on GitHub (#130)",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: "GitHub",
      committerEmail: "noreply@github.com",
    });

    // Allowed on push + refs/heads/main
    const mainPush = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: base,
      AFTER_SHA: squash,
    });
    expect(mainPush.status, mainPush.stderr + mainPush.stdout).toBe(0);
    expect(mainPush.stdout).toContain("GitHub <noreply@github.com>");
    expect(mainPush.stdout).not.toContain("authored and committed by");

    // Rejected on pull_request (even if GITHUB_REF is refs/heads/main or refs/pull/1/merge)
    const prRefPull = runGuard(repo, {
      EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/130/merge",
      BASE_SHA: base,
      HEAD_SHA: squash,
    });
    expect(prRefPull.status).not.toBe(0);
    expect(prRefPull.stdout).toContain("unexpected committer");

    const prRefMain = runGuard(repo, {
      EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/heads/main",
      BASE_SHA: base,
      HEAD_SHA: squash,
    });
    expect(prRefMain.status).not.toBe(0);

    // Rejected on push with missing/empty GITHUB_REF
    const pushMissingRef = runGuard(repo, {
      EVENT_NAME: "push",
      BEFORE_SHA: base,
      AFTER_SHA: squash,
    });
    expect(pushMissingRef.status).not.toBe(0);
    expect(pushMissingRef.stdout).toContain("unexpected committer");

    // Rejected on push to another branch
    const pushOtherBranch = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/release/0.2.2",
      BEFORE_SHA: base,
      AFTER_SHA: squash,
    });
    expect(pushOtherBranch.status).not.toBe(0);
    expect(pushOtherBranch.stdout).toContain("unexpected committer");
  });

  it("rejects mixed committer email/name, wrong author, forbidden trailers, mid-range violations, and empty ranges", () => {
    const repo = initTempRepo();
    const base = makeCommit(repo, {
      file: "0.txt",
      content: "0\n",
      message: "chore: base",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });

    // 1. Mixed name/email combinations on push to main
    const mixedCases: Array<[string, string]> = [
      ["GitHub", EXPECTED_EMAIL],
      [EXPECTED_NAME, "noreply@github.com"],
      ["GitHub Actions", "noreply@github.com"],
      ["GitHub", "actions@github.com"],
    ];
    let prev = base;
    for (const [idx, [cn, ce]] of mixedCases.entries()) {
      const sha = makeCommit(repo, {
        file: `mixed-${idx}.txt`,
        content: `${idx}\n`,
        message: `chore: mixed ${idx}`,
        authorName: EXPECTED_NAME,
        authorEmail: EXPECTED_EMAIL,
        committerName: cn,
        committerEmail: ce,
      });
      const res = runGuard(repo, {
        EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        BEFORE_SHA: prev,
        AFTER_SHA: sha,
      });
      expect(res.status, `Expected rejection for committer ${cn} <${ce}>`).not.toBe(0);
      expect(res.stdout).toContain("unexpected committer");
      prev = sha;
    }

    // 2. Wrong author even with exact GitHub committer on push to main
    const wrongAuthorSha = makeCommit(repo, {
      file: "wrong-author.txt",
      content: "x\n",
      message: "chore: wrong author",
      authorName: "GitHub",
      authorEmail: "noreply@github.com",
      committerName: "GitHub",
      committerEmail: "noreply@github.com",
    });
    const wrongAuthorRes = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: prev,
      AFTER_SHA: wrongAuthorSha,
    });
    expect(wrongAuthorRes.status).not.toBe(0);
    expect(wrongAuthorRes.stdout).toContain("unexpected author");

    // 3. Forbidden identity marker in trailer (case-insensitive) even with valid GitHub committer on push to main
    const forbiddenTrailer = ["Co-authored-by:", "Dev", "<" + "761551096" + "@" + "QQ.COM>"].join(" ");
    const forbiddenSha = makeCommit(repo, {
      file: "forbidden-trailer.txt",
      content: "t\n",
      message: `feat: test\n\n${forbiddenTrailer}`,
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: "GitHub",
      committerEmail: "noreply@github.com",
    });
    const forbiddenRes = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: wrongAuthorSha,
      AFTER_SHA: forbiddenSha,
    });
    expect(forbiddenRes.status).not.toBe(0);
    expect(forbiddenRes.stdout).toContain("forbidden identity marker");

    // Exceed the pipe buffer after an early match. A short-circuiting grep under pipefail
    // can otherwise make the producer exit with SIGPIPE and skip the forbidden marker.
    const longTrailerSha = makeCommit(repo, {
      file: "large-trailers.txt", content: "long\n",
      message: `feat: long trailers\n\n${forbiddenTrailer}\nDetails: ${"a".repeat(256 * 1024)}`,
      authorName: EXPECTED_NAME, authorEmail: EXPECTED_EMAIL,
      committerName: "GitHub", committerEmail: "noreply@github.com",
    });
    const longTrailerResult = runGuard(repo, {
      EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", BEFORE_SHA: forbiddenSha, AFTER_SHA: longTrailerSha,
    });
    expect(longTrailerResult.status).toBe(1);
    expect(longTrailerResult.stdout).toContain("forbidden identity marker");

    // 4. Mid-range violation across multiple commits (good -> bad -> good)
    const clean1 = makeCommit(repo, {
      file: "range-1.txt",
      content: "1\n",
      message: "feat: clean 1",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });
    makeCommit(repo, {
      file: "range-2.txt",
      content: "2\n",
      message: "feat: bad middle",
      authorName: "Other Person",
      authorEmail: "other@example.com",
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });
    const clean3 = makeCommit(repo, {
      file: "range-3.txt",
      content: "3\n",
      message: "feat: clean 3",
      authorName: EXPECTED_NAME,
      authorEmail: EXPECTED_EMAIL,
      committerName: EXPECTED_NAME,
      committerEmail: EXPECTED_EMAIL,
    });
    const midRangePush = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: clean1,
      AFTER_SHA: clean3,
    });
    expect(midRangePush.status).not.toBe(0);
    expect(midRangePush.stdout).toContain("unexpected author");

    const midRangePr = runGuard(repo, {
      EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/99/merge",
      BASE_SHA: clean1,
      HEAD_SHA: clean3,
    });
    expect(midRangePr.status).not.toBe(0);
    expect(midRangePr.stdout).toContain("unexpected author");

    // 5. Empty range rejected on both pull_request and push
    const emptyPr = runGuard(repo, {
      EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/99/merge",
      BASE_SHA: clean3,
      HEAD_SHA: clean3,
    });
    expect(emptyPr.status).not.toBe(0);
    expect(emptyPr.stdout).toContain("No commits resolved");

    const emptyPush = runGuard(repo, {
      EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      BEFORE_SHA: clean3,
      AFTER_SHA: clean3,
    });
    expect(emptyPush.status).not.toBe(0);
    expect(emptyPush.stdout).toContain("No commits resolved");
  });
});
