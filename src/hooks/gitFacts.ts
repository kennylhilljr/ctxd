/**
 * Mechanical git facts for the write-moments hooks (SPEC v6 9.2's PreCompact, Stop, SessionEnd
 * and PostToolUse rows): branch, HEAD, changed files and a working-tree fingerprint. Shells out
 * to `git` directly, scoped to a hook's own `cwd`; returns null/empty on any failure (not a git
 * repo, no `git` on PATH, timeout) rather than throwing, since none of these facts may ever break
 * a hook (SPEC 9.1). Each call times out after 2 s, or sooner when a hook deadline is set
 * (src/hooks/deadline.ts, HK-6): the calls are synchronous, so the hook's deadline timer could not
 * cut them short. With no time left, no git process is started at all.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { boundedTimeoutMs } from "./deadline.js";

const GIT_TIMEOUT_MS = 2000;

function git(cwd: string, args: string[]): string | null {
  const timeout = boundedTimeoutMs(GIT_TIMEOUT_MS);
  if (timeout <= 0) return null;
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", timeout, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export function gitHead(cwd: string): string | null {
  return git(cwd, ["rev-parse", "HEAD"]);
}

export interface GitHeadAndBranch {
  head: string | null;
  branch: string | null;
}

/** HEAD and the branch from one git process, since each process costs a hook several ms (NFR-3, HK-6). */
export function gitHeadAndBranch(cwd: string): GitHeadAndBranch {
  const [head, branch] = git(cwd, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"])?.split("\n") ?? [];
  return { head: head ?? null, branch: branch === undefined || branch === "HEAD" ? null : branch }; // "HEAD" itself means detached
}

function statusPorcelain(cwd: string): string | null {
  return git(cwd, ["status", "--porcelain"]);
}

/**
 * Changed (including untracked) file paths, repository-relative, from
 * `git status --porcelain -z -uall`: NUL-separated and untrimmed, so a leading status space is
 * kept, paths with spaces or non-ASCII characters are not quoted, untracked directories list
 * their files, and a rename or copy reports its new path. Null when git fails (not a repository,
 * timeout, output too large): unknown, never to be read as a clean tree.
 */
export function gitChangedFiles(cwd: string): string[] | null {
  const timeout = boundedTimeoutMs(GIT_TIMEOUT_MS);
  if (timeout <= 0) return null;
  let raw: string;
  try {
    raw = execFileSync("git", ["status", "--porcelain", "-z", "-uall"], {
      cwd,
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const fields = raw.split("\0");
  const files: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length <= 3) continue;
    files.push(entry.slice(3));
    if ("RC".includes(entry[0]!) || "RC".includes(entry[1]!)) i++; // the next field is the original path
  }
  return files;
}

/** `head` (as already read) plus a short hash of the working tree's dirty state, or null outside git (SPEC 9.2, 9.3). */
export function headFingerprint(cwd: string, head: string | null): string | null {
  if (head === null) return null;
  const dirty = createHash("sha1").update(statusPorcelain(cwd) ?? "").digest("hex").slice(0, 8);
  return `${head}:${dirty}`;
}

/** The current commit's sha and subject, or null outside git / with no commits yet. */
export function latestCommit(cwd: string): { sha: string; subject: string } | null {
  const sha = gitHead(cwd);
  if (sha === null) return null;
  const subject = git(cwd, ["log", "-1", "--format=%s"]);
  return subject === null ? null : { sha, subject };
}

/** Files changed by the current commit (SPEC 9.2's PostToolUse row). */
export function latestCommitFiles(cwd: string): string[] {
  const out = git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]);
  return out ? out.split("\n").filter((l) => l.length > 0) : [];
}
