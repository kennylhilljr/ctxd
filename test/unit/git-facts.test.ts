import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitChangedFiles } from "../../src/hooks/gitFacts.js";

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-gitfacts-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "a\n");
  writeFileSync(join(dir, "src", "old.ts"), "old\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return dir;
}

describe("gitChangedFiles (the checkpoint's working-tree changes, SPEC 7.5.4)", () => {
  it("keeps the first path whole, lists untracked directory contents, unquoted spaced paths and a rename's new path", () => {
    const dir = repo();
    writeFileSync(join(dir, "src", "a.ts"), "changed\n"); // unstaged: " M src/a.ts", the first line
    mkdirSync(join(dir, "src", "new"));
    writeFileSync(join(dir, "src", "new", "b.ts"), "b\n");
    writeFileSync(join(dir, "my notes.md"), "n\n");
    execFileSync("git", ["mv", "src/old.ts", "src/renamed.ts"], { cwd: dir, stdio: "ignore" });

    expect(gitChangedFiles(dir).sort()).toEqual(["my notes.md", "src/a.ts", "src/new/b.ts", "src/renamed.ts"]);
  });

  it("is empty for a clean tree, and null (unknown, not clean) when git fails", () => {
    expect(gitChangedFiles(repo())).toEqual([]);
    expect(gitChangedFiles(mkdtempSync(join(tmpdir(), "ctxd-nogit-")))).toBeNull();
    expect(gitChangedFiles(join(tmpdir(), "ctxd-missing-dir-does-not-exist"))).toBeNull();
  });
});
