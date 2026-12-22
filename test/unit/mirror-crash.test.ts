import * as realFs from "node:fs";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import type { WriteContext } from "../../src/store/write.js";
import { syncMirror } from "../../src/mirror/markdown.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { formatRef } from "../../src/model/refs.js";

/**
 * Simulates ctxd stopping in the middle of a mirror import (#85). Every filesystem mutation the mirror
 * makes goes through this hook; at the chosen step it snapshots the database and the mirror folder, as a
 * process killed at that instant would leave them. The test then "restarts" from the snapshot.
 */
const crash = vi.hoisted(() => ({ hook: undefined as undefined | (() => void) }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const wrap = <F extends (...args: never[]) => unknown>(fn: F) => ((...args: Parameters<F>) => {
    crash.hook?.();
    const out = fn(...args);
    crash.hook?.();
    return out;
  }) as F;
  const mocked = { ...fs, writeFileSync: wrap(fs.writeFileSync), renameSync: wrap(fs.renameSync), unlinkSync: wrap(fs.unlinkSync), mkdirSync: wrap(fs.mkdirSync) };
  return { ...mocked, default: mocked };
});

const scratch: string[] = [];
afterEach(() => {
  crash.hook = undefined;
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function context(dbPath: string, nodeId: string, clientId: string, create = false): WriteContext {
  const db = openDatabase(dbPath, { create });
  return { db, clock: new HlcClock(nodeId), nodeId, clientId, flags: new Map([["mirror", true]]) };
}

function count(ctx: WriteContext, table: "entries" | "events" | "mirror_files" | "mirror_conflicts" | "archive_requests"): number {
  return (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** Runs one import, stopping at mutation step `stopAt`, and returns the restarted state. */
function importStoppedAt(stopAt: number, sourcePath: string, content: string) {
  const root = mkdtempSync(join(tmpdir(), "ctxd-mirror-crash-")); scratch.push(root);
  const mirror = join(root, "mirror");
  const nodeId = newId(); const clientId = newId();
  const ctx = context(join(root, "ctxd.db"), nodeId, clientId, true);
  ctx.db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
  ctx.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(clientId, nodeId, newId(), new Date().toISOString());
  ctx.db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), new Date().toISOString());
  const source = join(mirror, sourcePath);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(source, content);

  const snapshot = join(root, "snapshot");
  let step = 0;
  let stopped = false;
  crash.hook = () => {
    if (stopped || step++ !== stopAt) return;
    stopped = true;
    mkdirSync(snapshot);
    realFs.writeFileSync(join(snapshot, "ctxd.db"), ctx.db.serialize());
    cpSync(mirror, join(snapshot, "mirror"), { recursive: true });
  };
  syncMirror(ctx, mirror);
  crash.hook = undefined;
  ctx.db.close();
  if (!stopped) return { stopped, ctx: undefined, mirror, source };
  // Restart from what the stopped process left behind.
  rmSync(mirror, { recursive: true });
  cpSync(join(snapshot, "mirror"), mirror, { recursive: true });
  return { stopped, ctx: context(join(snapshot, "ctxd.db"), nodeId, clientId), mirror, source };
}

function files(dir: string): string[] {
  return (realFs.readdirSync(dir, { recursive: true }) as string[])
    .filter((name) => name.endsWith(".md")).map((name) => relative(dir, join(dir, name))).sort();
}

function note(title: string, body: string): string {
  return `---\nkind: "note"\ntitle: ${JSON.stringify(title)}\n---\n# ${title}\n\n${body}\n`;
}

/** True when this filesystem treats names differing only in case as one file (the macOS default). */
function caseInsensitive(dir: string): boolean {
  const probe = join(dir, "case-probe");
  writeFileSync(probe, "");
  return existsSync(join(dir, "CASE-PROBE"));
}

function expectConverged(ctx: WriteContext, mirror: string, source: string | undefined): void {
  for (let i = 0; i < 2; i++) syncMirror(ctx, mirror);
  expect(count(ctx, "entries")).toBe(1);
  expect(count(ctx, "events")).toBe(1);
  expect(count(ctx, "mirror_conflicts")).toBe(0);
  expect(count(ctx, "archive_requests")).toBe(0);
  if (source) expect(existsSync(source)).toBe(false);
  const { entry_id: id } = ctx.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string };
  const tracked = ctx.db.prepare("SELECT path, entry_id, file_hash FROM mirror_files").all() as { path: string; entry_id: string; file_hash: string }[];
  expect(tracked).toHaveLength(1);
  expect(tracked[0]!.entry_id).toBe(id);
  expect(files(mirror)).toEqual([tracked[0]!.path]); // a case alias left by a stop is renamed back
  const text = readFileSync(join(mirror, tracked[0]!.path), "utf8");
  expect(text).toContain(`ref: "ctxd:sample-app/${id}"`);
  expect(createHash("sha256").update(text).digest("hex")).toBe(tracked[0]!.file_hash);
}

describe("mirror import survives a stop at any step (#85, FS-6, Spec 12.1)", () => {
  it("never imports a new file twice, wherever ctxd stops during its first cycle", () => {
    let steps = 0;
    for (; ; steps++) {
      const run = importStoppedAt(steps, "sample-app/new-note.md", note("Stopped note", "Body"));
      if (!run.stopped) break;
      expectConverged(run.ctx!, run.mirror, run.source);
      run.ctx!.db.close();
    }
    expect(steps).toBeGreaterThan(4); // the import and the export each made several mutations
  });

  it("converges to one entry for any note and any stop point (#85, property)", async () => {
    const text = fc.string({ minLength: 1, maxLength: 40 }).map((s) => s.replace(/[\r\n#-]/g, "").trim()).filter((s) => s.length > 0);
    await fc.assert(fc.property(fc.nat({ max: 12 }), text, text, (stopAt, title, body) => {
      const run = importStoppedAt(stopAt, "sample-app/new-note.md", note(title, `${body}\u200b`)); // zero-width space: the sanitizer changes the body
      if (!run.stopped) return;
      expectConverged(run.ctx!, run.mirror, run.source);
      run.ctx!.db.close();
    }), { numRuns: 40 });
  });

  it("keeps an edit to the canonical file written before a stop, even with the import still pending (#88)", () => {
    let edited = 0;
    for (let steps = 0; ; steps++) {
      const run = importStoppedAt(steps, "sample-app/new-note.md", note("Stopped note", "Body"));
      if (!run.stopped) break;
      const ctx = run.ctx!;
      const tracked = new Set((ctx.db.prepare("SELECT path FROM mirror_files").all() as { path: string }[]).map((r) => r.path));
      const untracked = files(run.mirror).filter((p) => p !== "sample-app/new-note.md" && !tracked.has(p));
      for (const path of untracked) {
        const file = join(run.mirror, path);
        writeFileSync(file, readFileSync(file, "utf8").replace("\nBody\n", "\nEdited after stop\n"));
        edited++;
      }
      for (let i = 0; i < 2; i++) syncMirror(ctx, run.mirror);
      expect(count(ctx, "entries")).toBe(1);
      expect(existsSync(run.source)).toBe(false);
      if (untracked.length > 0) expect(ctx.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited after stop" });
      ctx.db.close();
    }
    expect(edited).toBeGreaterThan(0); // some stop left the canonical file written but untracked
  });

  it("removes a written file whose entry stops being mirrored before it is tracked, wherever ctxd stops (#91)", () => {
    let untrackedRendered = 0;
    for (const change of ["archive", "seal"] as const) {
      for (let steps = 0; ; steps++) {
        const run = importStoppedAt(steps, "sample-app/new-note.md", note("Stopped note", "Body"));
        if (!run.stopped) break;
        const ctx = run.ctx!;
        const entry = ctx.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string } | undefined;
        if (!entry) { ctx.db.close(); continue; } // stopped before the import committed: nothing to retire
        const tracked = new Set((ctx.db.prepare("SELECT path FROM mirror_files").all() as { path: string }[]).map((r) => r.path));
        const withRef = () => files(run.mirror).filter((p) => readFileSync(join(run.mirror, p), "utf8").includes(`ref: "ctxd:sample-app/${entry.entry_id}"`));
        if (withRef().some((p) => !tracked.has(p))) untrackedRendered++;
        if (change === "archive") setEntryStatus(ctx, formatRef("sample-app", entry.entry_id), "archived");
        else {
          const poolId = newId();
          ctx.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(poolId, `sealed/${poolId}.db`, new Date().toISOString());
          ctx.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) SELECT ?, scope_id, 'write' FROM scopes WHERE name = 'sample-app'").run(poolId);
        }
        for (let i = 0; i < 2; i++) syncMirror(ctx, run.mirror);
        expect(withRef()).toEqual([]);
        expect(count(ctx, "mirror_files")).toBe(0);
        expect(count(ctx, "mirror_conflicts")).toBe(0); // an unedited render leaves no conflict copy
        ctx.db.close();
      }
    }
    expect(untrackedRendered).toBeGreaterThan(0); // some stop left the rendered file written but untracked
  });

  it("keeps a file whose canonical path differs only in case from where it was saved", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxd-case-")); scratch.push(dir);
    if (!caseInsensitive(dir)) return; // the hazard needs a case-insensitive filesystem
    const skill = "---\nkind: \"skill\"\ntitle: \"foo\"\n---\n# foo\n\n---\nname: foo\ndescription: Does foo things\n---\nInstructions\n";
    let steps = 0;
    for (; ; steps++) {
      // Saved as skill.md; the canonical path is skills/foo/SKILL.md, the same file here.
      const run = importStoppedAt(steps, "sample-app/skills/foo/skill.md", skill);
      if (!run.stopped) {
        expect(files(run.mirror)).toEqual(["sample-app/skills/foo/SKILL.md"]);
        break;
      }
      expectConverged(run.ctx!, run.mirror, undefined);
      // A partial save without frontmatter is a conflict on the tracked file, never a second entry.
      writeFileSync(join(run.mirror, "sample-app/skills/foo/SKILL.md"), "# foo\n\npartial");
      syncMirror(run.ctx!, run.mirror);
      expect(count(run.ctx!, "entries")).toBe(1);
      run.ctx!.db.close();
    }
    expect(steps).toBeGreaterThan(2);
  });
});
