import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { collidingMirrorFiles, confirmArchiveRequest, exportMarkdown, importMarkdown, mirrorRelativePath, parseMarkdown, syncMirror } from "../../src/mirror/markdown.js";
import { checkMirrorSkips } from "../../src/cli/doctor.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { formatRef } from "../../src/model/refs.js";
import { purgeEntry } from "../../src/store/purge.js";
import { SealedPoolStore, TestDatabaseProvider } from "../../src/sealed/store.js";
import { TestKeyProvider } from "../../src/sealed/key-provider.js";

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ctxd-mirror-")); scratch.push(root);
  const db = openDatabase(join(root, "ctxd.db"), { create: true });
  const nodeId = newId(); const humanId = newId(); const scopeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), new Date().toISOString());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, new Date().toISOString());
  const ctx: WriteContext = { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId, flags: new Map([["mirror", true]]) };
  return { root, mirror: join(root, "mirror"), db, ctx };
}

function count(f: ReturnType<typeof fixture>, table: "entries" | "events"): number {
  return (f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

/** Gives `second` the slug of `first`, an offline slug collision; returns their shared canonical path. */
function collide(f: ReturnType<typeof fixture>, first: string, second: string): string {
  const { slug } = f.db.prepare("SELECT slug FROM entries WHERE entry_id = ?").get(first) as { slug: string };
  f.db.prepare("UPDATE entries SET slug = ? WHERE entry_id = ?").run(slug, second);
  return join("sample-app", "notes", `${slug}.md`);
}

/** A colliding entry's mirror path: its canonical path with its entry id before `.md` (#95). */
function idPath(canonical: string, entryId: string): string {
  return canonical.replace(/\.md$/, `.${entryId.toLowerCase()}.md`);
}

function trackedEntries(f: ReturnType<typeof fixture>): string[] {
  return (f.db.prepare("SELECT entry_id FROM mirror_files ORDER BY entry_id").all() as { entry_id: string }[]).map((row) => row.entry_id);
}

function createNote(f: ReturnType<typeof fixture>, kind: "note" | "decision" = "note") {
  const result = writeEntry(f.ctx, { scope: "sample-app", kind, title: "Mirror entry", body: "Original body", request_id: newId() } as never);
  if ("held" in result) throw new Error("unexpected held write");
  return result;
}

describe("Markdown export and mirror (Spec v9 section 12.1)", () => {
  it("exports frontmatter and body at the stable entry path", () => {
    const f = fixture(); createNote(f);
    expect(exportMarkdown(f.db, join(f.root, "export"))).toEqual({ written: 1 });
    const path = join(f.root, "export", "sample-app", "notes");
    const name = (f.db.prepare("SELECT slug FROM entries").get() as { slug: string }).slug;
    const text = readFileSync(join(path, `${name}.md`), "utf8");
    expect(text).toContain('kind: "note"');
    expect(text).toContain("# Mirror entry\n\nOriginal body");
  });

  it("round trips an edit through the event write path", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited body"));
    const result = syncMirror(f.ctx, f.mirror);
    expect(result.applied).toBe(1);
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited body" });
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(2);
  });

  it("honors status and review date frontmatter as events", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    const edited = readFileSync(file, "utf8").replace('status: "active"', 'status: "archived"').replace("review_after: null", 'review_after: "2027-01-02"');
    writeFileSync(file, edited);
    syncMirror(f.ctx, f.mirror);
    expect(f.db.prepare("SELECT status, review_after FROM entries").get()).toEqual({ status: "archived", review_after: "2027-01-02" });
    expect(f.db.prepare("SELECT op FROM events ORDER BY origin_seq").all()).toEqual([{ op: "create" }, { op: "status" }, { op: "status" }]);
  });

  // FS-AC-3
  it("records a status edit in the mirror as an event authored by the human client (FS-AC-3)", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace('status: "active"', 'status: "archived"'));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    const events = f.db.prepare(
      "SELECT e.op, e.part, e.payload, c.name, c.vendor FROM events e JOIN clients c ON c.client_id = e.client_id WHERE e.op = 'status'",
    ).all() as { op: string; part: string; payload: string; name: string; vendor: string }[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ part: "status", name: "human", vendor: "human" });
    expect(JSON.parse(events[0]!.payload)).toMatchObject({ status: "archived" });
  });

  it("allows a status-only edit to an immutable entry using status_rev", () => {
    const f = fixture(); createNote(f, "decision"); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace('status: "active"', 'status: "archived"'));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(f.db.prepare("SELECT status FROM entries").get()).toEqual({ status: "archived" });
  });

  it("writes a conflict copy for a stale revision and does not apply it", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    const parsed = parseMarkdown(readFileSync(file, "utf8"), "fallback");
    writeFileSync(file, readFileSync(file, "utf8").replace(`rev: ${JSON.stringify(parsed.meta.rev)}`, 'rev: "1-stale"').replace("Original body", "Stale body"));
    const result = syncMirror(f.ctx, f.mirror);
    expect(result.conflicts).toBe(1);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(true);
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Original body" });
  });

  // Simulates a stop after the export loop wrote the file but before it recorded it in mirror_files.
  function writtenButUntracked(f: ReturnType<typeof fixture>, kind: "note" | "decision" = "note"): string {
    createNote(f, kind); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    f.db.prepare("DELETE FROM mirror_files").run();
    return join(f.mirror, state.path);
  }

  it("keeps an edit to a written but untracked mirror file after a stop (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited while stopped" });
    expect(readFileSync(file, "utf8")).toContain("Edited while stopped");
    expect(count(f, "entries")).toBe(1);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files").get() as { n: number }).n).toBe(1);
  });

  it("re-tracks an unedited untracked mirror file without new events (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0 });
    expect(count(f, "events")).toBe(1);
    expect(existsSync(file)).toBe(true);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files").get() as { n: number }).n).toBe(1);
  });

  it("keeps a conflict copy when the entry changed while an untracked file was edited (#88, FS-AC-4)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const row = f.db.prepare("SELECT entry_id, content_rev FROM entries").get() as { entry_id: string; content_rev: string };
    writeEntry(f.ctx, { scope: "sample-app", id: row.entry_id, expected_rev: row.content_rev, kind: "note", title: "Mirror entry", body: "Changed elsewhere", request_id: newId() } as never);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Changed elsewhere" });
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited while stopped");
  });

  it("keeps a conflict copy for an untracked edit to an immutable entry (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f, "decision");
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Original body" });
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(true);
  });

  it("finds an untracked file's entry by its path, ignoring an edited ref (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const text = readFileSync(file, "utf8");
    const ref = parseMarkdown(text, "fallback").meta.ref!;
    writeFileSync(file, text.replace(ref, "ctxd:sample-app/01ARZ3NDEKTSV4RRFFQ69G5FAV").replace("Original body", "Edited while stopped"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited while stopped" });
    expect(readFileSync(file, "utf8")).toContain(`ref: ${JSON.stringify(ref)}`);
  });

  it("keeps a refused untracked edit as a conflict copy (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped").replace(/^tags: .*$/m, "tags: 5"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Original body" });
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited while stopped");
    expect(f.db.prepare("SELECT reason FROM mirror_conflicts").get()).toMatchObject({ reason: expect.stringContaining("could not be applied") });
  });

  it("applies none of an untracked edit that is refused part way (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped").replace("review_after: null", 'review_after: {"bad":1}'));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(f.db.prepare("SELECT body, review_after FROM entries").get()).toEqual({ body: "Original body", review_after: null });
    expect(count(f, "events")).toBe(1);
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited while stopped");
  });

  it("keeps the write path's rejection record for a refused untracked edit (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "AKIAABCDEFGHIJKLMNOP is our access key"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Original body" });
    expect(f.db.prepare("SELECT code FROM rejections").all()).toEqual([{ code: "REDACTED_SECRET" }]);
  });

  it("surfaces a tracked edit's write refusal as the original error (#88)", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "AKIAABCDEFGHIJKLMNOP is our access key"));
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(expect.objectContaining({ code: "REDACTED_SECRET", message: "Content matched a secret detector" }));
    expect(f.db.prepare("SELECT code FROM rejections").all()).toEqual([{ code: "REDACTED_SECRET" }]);
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Original body" });
  });

  it("reconciles an untracked edit with its ref removed instead of importing a duplicate (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^ref: .*\n/m, "").replace("Original body", "Edited while stopped"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(count(f, "entries")).toBe(1);
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited while stopped" });
  });

  it("keeps an unparseable untracked edit as a conflict copy (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const broken = readFileSync(file, "utf8").replace("\n---\n", "\n").replace("Original body", "Half saved");
    writeFileSync(file, broken);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(count(f, "entries")).toBe(1);
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Half saved");
    expect(readFileSync(file, "utf8")).toContain("Original body");
  });

  it("leaves an untracked edit in place when its conflict copy cannot be written (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    mkdirSync(file.replace(/\.md$/, ".conflict.md"));
    const edited = readFileSync(file, "utf8").replace(/^rev: .*$/m, 'rev: "1-stale"').replace("Original body", "Edited while stopped");
    writeFileSync(file, edited);
    syncMirror(f.ctx, f.mirror);
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files").get() as { n: number }).n).toBe(0);
    rmSync(file.replace(/\.md$/, ".conflict.md"), { recursive: true });
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1 });
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited while stopped");
  });

  it("reconciles an untracked edit saved under another letter case (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const probe = join(f.root, "case-probe"); writeFileSync(probe, "");
    if (!existsSync(join(f.root, "CASE-PROBE"))) return; // the hazard needs a case-insensitive filesystem
    const alias = join(dirname(file), basename(file, ".md").toUpperCase() + ".md");
    const text = readFileSync(file, "utf8").replace("Original body", "Edited while stopped");
    rmSync(file); writeFileSync(alias, text);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(count(f, "entries")).toBe(1);
    expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body: "Edited while stopped" });
    expect(readdirSync(dirname(file))).toEqual([basename(file)]);
  });

  it("never reconciles or overwrites an untracked file at a path two entries share (#88, #95)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    f.db.prepare("DELETE FROM mirror_files").run(); // a stop before tracking
    const second = createNote(f); collide(f, first.id, second.id);
    const file = join(f.mirror, state.path);
    const edited = readFileSync(file, "utf8").replace("Original body", "Edited while stopped");
    writeFileSync(file, edited);
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0 });
      expect(readFileSync(file, "utf8")).toBe(edited);
    }
    expect(f.db.prepare("SELECT DISTINCT body FROM entries").all()).toEqual([{ body: "Original body" }]);
    expect(count(f, "entries")).toBe(2);
    expect(f.db.prepare("SELECT code, attempts FROM mirror_skips").all()).toEqual([{ code: "REV_CONFLICT", attempts: 2 }]);
    expect(checkMirrorSkips(f.db)).toMatchObject({ ok: false, detail: expect.stringContaining("slug collision") });
    expect(trackedEntries(f)).toEqual([first.id, second.id].sort());
  });

  it("keeps holding a shared file once the collision is resolved, until it is removed (#95)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    f.db.prepare("DELETE FROM mirror_files").run();
    const second = createNote(f); collide(f, first.id, second.id);
    const file = join(f.mirror, state.path);
    const edited = readFileSync(file, "utf8").replace(formatRef("sample-app", first.id), formatRef("sample-app", second.id)).replace("Original body", "Meant for the second");
    writeFileSync(file, edited);
    syncMirror(f.ctx, f.mirror);
    setEntryStatus(f.ctx, formatRef("sample-app", second.id), "archived"); // the path has one owner again
    for (let cycle = 0; cycle < 2; cycle++) {
      expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0 });
      expect(readFileSync(file, "utf8")).toBe(edited);
    }
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Original body" });
    rmSync(file);
    syncMirror(f.ctx, f.mirror);
    expect(readFileSync(file, "utf8")).toContain(formatRef("sample-app", first.id));
    expect(f.db.prepare("SELECT path, entry_id FROM mirror_files").all()).toEqual([{ path: state.path, entry_id: first.id }]);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(0);
  });

  it("keeps holding a shared file when the collision resolves during the same cycle (#95)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    f.db.prepare("DELETE FROM mirror_files").run();
    const second = createNote(f); collide(f, first.id, second.id);
    const file = join(f.mirror, state.path);
    const edited = readFileSync(file, "utf8").replace("Original body", "Meant for one of them");
    writeFileSync(file, edited);
    syncMirror(f.ctx, f.mirror);
    const own = join(f.mirror, idPath(state.path, second.id));
    writeFileSync(own, readFileSync(own, "utf8").replace('status: "active"', 'status: "archived"')); // resolves it mid-cycle
    syncMirror(f.ctx, f.mirror);
    expect(f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(second.id)).toEqual({ status: "archived" });
    expect(readFileSync(file, "utf8")).toBe(edited);
    syncMirror(f.ctx, f.mirror);
    expect(readFileSync(file, "utf8")).toBe(edited);
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Original body" });
  });

  it("keeps holding a shared file saved under another letter case through a mid-cycle resolution (#95)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    const upper = join(f.mirror, dirname(canonical), basename(canonical).toUpperCase().replace(/\.MD$/, ".md"));
    writeFileSync(upper, "An edit meant for one of them\n");
    syncMirror(f.ctx, f.mirror);
    const own = join(f.mirror, idPath(canonical, second.id));
    writeFileSync(own, readFileSync(own, "utf8").replace('status: "active"', 'status: "archived"'));
    syncMirror(f.ctx, f.mirror);
    expect(readFileSync(upper, "utf8")).toBe("An edit meant for one of them\n");
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Original body" });
  });

  it("keeps holding a shared file renamed by letter case as the collision resolves (#95)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    const held = join(f.mirror, canonical);
    writeFileSync(held, "An edit meant for one of them\n");
    syncMirror(f.ctx, f.mirror);
    const upper = join(f.mirror, dirname(canonical), basename(canonical).toUpperCase().replace(/\.MD$/, ".md"));
    renameSync(held, `${held}.tmp`); renameSync(`${held}.tmp`, upper);
    setEntryStatus(f.ctx, formatRef("sample-app", second.id), "archived");
    for (let cycle = 0; cycle < 2; cycle++) {
      syncMirror(f.ctx, f.mirror);
      expect(readFileSync(upper, "utf8")).toBe("An edit meant for one of them\n");
    }
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Original body" });
  });

  it("removes an untracked colliding file once its entry is archived (#95, #91)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    f.db.prepare("DELETE FROM mirror_files WHERE entry_id = ?").run(second.id); // a stop before tracking
    setEntryStatus(f.ctx, formatRef("sample-app", second.id), "archived");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(join(f.mirror, idPath(canonical, second.id)))).toBe(false);
    expect(readdirSync(join(f.mirror, dirname(canonical)))).toEqual([basename(canonical)]);
  });

  it("names each colliding entry's file for a shared canonical path, for ctxd open (#95)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    expect(collidingMirrorFiles(join(f.mirror, canonical))).toEqual([first.id, second.id].map((id) => join(f.mirror, idPath(canonical, id))).sort());
    writeFileSync(join(f.mirror, canonical), "A held file at the shared path\n");
    syncMirror(f.ctx, f.mirror);
    expect(collidingMirrorFiles(join(f.mirror, canonical))).toHaveLength(2);
    rmSync(join(f.mirror, canonical));
    setEntryStatus(f.ctx, formatRef("sample-app", second.id), "archived"); syncMirror(f.ctx, f.mirror);
    expect(collidingMirrorFiles(join(f.mirror, canonical))).toEqual([]);
  });

  it("mirrors each of two entries sharing a canonical path to its own file (#95, FS-6)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ written: 2, applied: 0, conflicts: 0 });
    expect(existsSync(join(f.mirror, canonical))).toBe(false);
    for (const id of [first.id, second.id]) {
      expect(readFileSync(join(f.mirror, idPath(canonical, id)), "utf8")).toContain(formatRef("sample-app", id));
    }
    const events = count(f, "events");
    syncMirror(f.ctx, f.mirror);
    expect(count(f, "events")).toBe(events);
    expect(trackedEntries(f)).toEqual([first.id, second.id].sort());
    expect(exportMarkdown(f.db, join(f.root, "export"))).toEqual({ written: 2 });
    expect(readdirSync(join(f.root, "export", dirname(canonical))).sort()).toEqual([first.id, second.id].map((id) => basename(idPath(canonical, id))).sort());
  });

  it("applies an edit to one colliding entry's file and leaves the other entry alone (#95)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    const file = join(f.mirror, idPath(canonical, second.id));
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited second"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(second.id)).toEqual({ body: "Edited second" });
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Original body" });
    expect(readFileSync(join(f.mirror, idPath(canonical, first.id)), "utf8")).toContain("Original body");
  });

  it("moves a tracked file to its own path when a collision arrives, keeping its edit (#95)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited before the collision"));
    const second = createNote(f); collide(f, first.id, second.id); // replicated in from another node
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0, archiveRequests: 0 });
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Edited before the collision" });
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(second.id)).toEqual({ body: "Original body" });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(join(f.mirror, idPath(state.path, first.id)), "utf8")).toContain("Edited before the collision");
    expect(readFileSync(join(f.mirror, idPath(state.path, second.id)), "utf8")).toContain("Original body");
    expect(trackedEntries(f)).toEqual([first.id, second.id].sort());
  });

  it("keeps a stale edit to a moved file as a conflict copy (#95, FS-AC-4)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Stale edit"));
    writeEntry(f.ctx, { scope: "sample-app", id: first.id, expected_rev: first.rev, kind: "note", title: "Mirror entry", body: "Changed elsewhere", request_id: newId() } as never);
    const second = createNote(f); collide(f, first.id, second.id);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Stale edit");
    expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: "Changed elsewhere" });
    expect(f.db.prepare("SELECT path, entry_id FROM mirror_conflicts").all()).toEqual([{ path: state.path, entry_id: first.id }]);
  });

  it("returns an entry to its canonical path once the collision is resolved (#95)", () => {
    const f = fixture(); const first = createNote(f); const second = createNote(f);
    const canonical = collide(f, first.id, second.id); syncMirror(f.ctx, f.mirror);
    setEntryStatus(f.ctx, formatRef("sample-app", second.id), "archived");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ archiveRequests: 0 });
    expect(readFileSync(join(f.mirror, canonical), "utf8")).toContain(formatRef("sample-app", first.id));
    expect(readdirSync(join(f.mirror, dirname(canonical)))).toEqual([basename(canonical)]);
    expect(f.db.prepare("SELECT path, entry_id FROM mirror_files").all()).toEqual([{ path: canonical, entry_id: first.id }]);
  });

  it("records one archive request, not one per cycle, for a file deleted as its path moves (#95)", () => {
    const f = fixture(); const first = createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    rmSync(join(f.mirror, state.path));
    const second = createNote(f); collide(f, first.id, second.id);
    expect(syncMirror(f.ctx, f.mirror).archiveRequests).toBe(1);
    expect(syncMirror(f.ctx, f.mirror).archiveRequests).toBe(0);
    expect(f.db.prepare("SELECT entry_id FROM archive_requests").all()).toEqual([{ entry_id: first.id }]);
  });

  it("converges with every colliding entry keeping its own edit, however often it syncs (#95, property)", async () => {
    const body = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,38}[A-Za-z0-9]$/);
    await fc.assert(fc.property(fc.boolean(), body, body, fc.integer({ min: 1, max: 3 }), (trackedBefore, a, b, cycles) => {
      const f = fixture(); const first = createNote(f);
      if (trackedBefore) syncMirror(f.ctx, f.mirror);
      const second = createNote(f); const canonical = collide(f, first.id, second.id);
      syncMirror(f.ctx, f.mirror);
      for (const [id, text] of [[first.id, a], [second.id, b]] as const) {
        const file = join(f.mirror, idPath(canonical, id));
        writeFileSync(file, readFileSync(file, "utf8").replace("Original body", text));
      }
      for (let i = 0; i < cycles; i++) syncMirror(f.ctx, f.mirror);
      const events = count(f, "events");
      syncMirror(f.ctx, f.mirror);
      expect(count(f, "events")).toBe(events);
      expect(count(f, "entries")).toBe(2);
      expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(first.id)).toEqual({ body: a });
      expect(f.db.prepare("SELECT body FROM entries WHERE entry_id = ?").get(second.id)).toEqual({ body: b });
      expect(existsSync(join(f.mirror, canonical))).toBe(false);
      expect(trackedEntries(f)).toEqual([first.id, second.id].sort());
    }), { numRuns: 25 });
  });

  it("removes an untracked file whose edit archived its entry (#88)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace('status: "active"', 'status: "archived"'));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 1, conflicts: 0 });
    expect(f.db.prepare("SELECT status FROM entries").get()).toEqual({ status: "archived" });
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files").get() as { n: number }).n).toBe(0);
  });

  function mirrorCount(f: ReturnType<typeof fixture>, table: "mirror_files" | "mirror_conflicts"): number {
    return (f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  }

  function sealScope(f: ReturnType<typeof fixture>): void {
    const poolId = newId();
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string }).scope_id;
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(poolId, `sealed/${poolId}.db`, new Date().toISOString());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
  }

  function entryRef(f: ReturnType<typeof fixture>): string {
    return formatRef("sample-app", (f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string }).entry_id);
  }

  it("removes an unedited untracked file of an entry archived while it was untracked (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    setEntryStatus(f.ctx, entryRef(f), "archived");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0 });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(false);
    expect(mirrorCount(f, "mirror_files")).toBe(0);
    expect(mirrorCount(f, "mirror_conflicts")).toBe(0);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ written: 0, applied: 0, conflicts: 0 });
  });

  it("keeps an edit to an untracked file of an entry no longer mirrored as a conflict copy (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
    setEntryStatus(f.ctx, entryRef(f), "quarantined");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited while stopped");
    expect(f.db.prepare("SELECT body, status FROM entries").get()).toEqual({ body: "Original body", status: "quarantined" });
    expect(mirrorCount(f, "mirror_conflicts")).toBe(1);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0 });
  });

  it("deletes an edited untracked file and its conflict copy when the scope becomes sealed (#91, Spec 12.1)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Secret plaintext edit"));
    const conflict = file.replace(/\.md$/, ".conflict.md");
    writeFileSync(conflict, "Older plaintext");
    sealScope(f);
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(conflict)).toBe(false);
    expect(mirrorCount(f, "mirror_files")).toBe(0);
  });

  it("deletes an untracked sealed-scope file even with its ref edited or its frontmatter broken (#91, Spec 12.1)", () => {
    for (const edit of [(t: string) => t.replace(/ref: "[^"]+"/, 'ref: "ctxd:sample-app/01JABCDEF000000000007K2PQZ"'), (t: string) => t.replace(/\n---\n/, "\n")]) {
      const f = fixture(); const file = writtenButUntracked(f);
      writeFileSync(file, edit(readFileSync(file, "utf8")));
      sealScope(f);
      syncMirror(f.ctx, f.mirror);
      expect(existsSync(file)).toBe(false);
      expect(count(f, "entries")).toBe(1);
      expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(0);
    }
  });

  it("keeps a sealed-scope note whose body only mentions a ref, and removes one with an indented single-quoted ref (#91)", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    sealScope(f);
    const note = join(f.mirror, "sample-app", "notes", "plain.md");
    const quoted = join(f.mirror, "sample-app", "notes", "quoted.md");
    writeFileSync(note, '---\nkind: "note"\n---\n# Plain\n\nref: "ctxd:sample-app/01JABCDEF000000000007K2PQZ"\n');
    writeFileSync(quoted, "---\n  ref: 'ctxd:sample-app/01JABCDEF000000000007K2PQZ'\nkind: note\n# Quoted\n\nBody\n");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(note)).toBe(true); // a new note, refused and skipped (#72)
    expect(existsSync(quoted)).toBe(false);
  });

  it("keeps an untracked file with broken frontmatter as a conflict copy when its entry is archived (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n---\n/, "\n"));
    setEntryStatus(f.ctx, entryRef(f), "archived");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1 });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(true);
  });

  it("deletes a conflict copy kept for an archived entry once its scope is sealed or it is purged (#91, Spec 12.1)", () => {
    for (const change of ["sealed", "purged"] as const) {
      const f = fixture(); const file = writtenButUntracked(f);
      writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
      setEntryStatus(f.ctx, entryRef(f), "archived");
      syncMirror(f.ctx, f.mirror);
      const conflict = file.replace(/\.md$/, ".conflict.md");
      expect(existsSync(conflict)).toBe(true);
      if (change === "sealed") sealScope(f); else purgeEntry(f.ctx, entryRef(f), "test");
      syncMirror(f.ctx, f.mirror);
      expect(existsSync(conflict)).toBe(false);
      expect(mirrorCount(f, "mirror_conflicts")).toBe(0);
    }
  });

  it("recognizes an untracked file saved with Windows line endings and never imports it again (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
    setEntryStatus(f.ctx, entryRef(f), "archived");
    syncMirror(f.ctx, f.mirror); syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(count(f, "entries")).toBe(1);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(false); // unedited, so no conflict copy
  });

  it("keeps an untracked file whose tags line was removed as a conflict copy when its entry is archived (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/\ntags: .*\n/, "\n"));
    setEntryStatus(f.ctx, entryRef(f), "archived");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1 });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(true);
  });

  it("deletes an untracked file, ref'd or broken, left in a scope sealed by the real seal flow (#91, Spec 12.1)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const second = writeEntry(f.ctx, { scope: "sample-app", kind: "note", title: "Second entry", body: "Other body", request_id: newId() } as never);
    if ("held" in second) throw new Error("unexpected held write");
    syncMirror(f.ctx, f.mirror);
    const secondPath = (f.db.prepare("SELECT path FROM mirror_files WHERE entry_id = ?").get(second.id) as { path: string }).path;
    f.db.prepare("DELETE FROM mirror_files").run();
    const broken = join(f.mirror, secondPath);
    writeFileSync(broken, readFileSync(broken, "utf8").replace(/\n---\n/, "\n")); // unclosed frontmatter
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string }).scope_id;
    const poolId = newId();
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES (?, 'pool-private', ?)").run(poolId, new Date().toISOString());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
    const sealedFile = new SealedPoolStore(f.db, f.root, new TestKeyProvider(), new TestDatabaseProvider(), 1).seal(poolId, f.ctx.nodeId);
    f.db.prepare("UPDATE pools SET storage = 'sealed', sealed_file = ? WHERE pool_id = ?").run(sealedFile, poolId); // the pool_seal ACL event
    expect(count(f, "entries")).toBe(0); // sealing erased the entries from this database
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(broken)).toBe(false);
  });

  it("deletes an untracked skill file of a purged entry rebuilt without its skill name (#91)", () => {
    const f = fixture();
    const skill = writeEntry(f.ctx, { scope: "sample-app", kind: "skill", title: "foo", body: "---\nname: foo\ndescription: Does foo things\n---\nInstructions", request_id: newId() } as never);
    if ("held" in skill) throw new Error("unexpected held write");
    syncMirror(f.ctx, f.mirror);
    const { path } = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    f.db.prepare("DELETE FROM mirror_files").run();
    purgeEntry(f.ctx, formatRef("sample-app", skill.id), "test");
    f.db.prepare("UPDATE entries SET skill_name = NULL").run(); // as a rebuild from the purge event leaves it
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(join(f.mirror, path))).toBe(false);
  });

  it("converges after an untracked file's entry leaves the mirror, whatever the change and edit (#91, property)", async () => {
    const changes = ["archived", "deleted", "superseded", "quarantined", "purged", "sealed"] as const;
    await fc.assert(fc.property(fc.constantFrom(...changes), fc.boolean(), fc.nat({ max: 2 }), (change, edited, extraCycles) => {
      const f = fixture(); const file = writtenButUntracked(f);
      if (edited) writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
      if (change === "purged") purgeEntry(f.ctx, entryRef(f), "test");
      else if (change === "sealed") sealScope(f);
      else f.db.prepare("UPDATE entries SET status = ?").run(change); // the status alone decides mirroring
      const events = count(f, "events");
      syncMirror(f.ctx, f.mirror);
      expect(count(f, "events")).toBe(events); // cleanup records no events
      const after = readdirSync(f.mirror, { recursive: true }).sort();
      for (let i = 0; i < extraCycles; i++) expect(syncMirror(f.ctx, f.mirror)).toEqual({ written: 0, applied: 0, conflicts: 0, archiveRequests: 0 });
      expect(readdirSync(f.mirror, { recursive: true }).sort()).toEqual(after);
      expect(existsSync(file)).toBe(false);
      const kept = edited && change !== "purged" && change !== "sealed";
      expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(kept);
      expect(mirrorCount(f, "mirror_conflicts")).toBe(kept ? 1 : 0);
      expect(mirrorCount(f, "mirror_files")).toBe(0);
    }), { numRuns: 30 });
  });

  it("deletes an untracked file of a purged entry (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    writeFileSync(file, readFileSync(file, "utf8").replace("Original body", "Edited while stopped"));
    purgeEntry(f.ctx, entryRef(f), "test");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(file.replace(/\.md$/, ".conflict.md"))).toBe(false);
  });

  it("leaves a copy of an inactive entry's file outside its canonical path alone (#91)", () => {
    const f = fixture(); const file = writtenButUntracked(f);
    const copy = join(dirname(file), "my-copy.md");
    writeFileSync(copy, readFileSync(file, "utf8"));
    setEntryStatus(f.ctx, entryRef(f), "archived");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(copy)).toBe(true);
    expect(count(f, "entries")).toBe(1);
  });

  it("converges to the edited body whether or not the file was tracked before the edit (#88, property)", async () => {
    await fc.assert(fc.property(fc.boolean(), fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 ]{0,38}[A-Za-z0-9]$/), (stopped, body) => {
      const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
      const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
      if (stopped) f.db.prepare("DELETE FROM mirror_files").run();
      const file = join(f.mirror, state.path);
      writeFileSync(file, readFileSync(file, "utf8").replace("Original body", body));
      syncMirror(f.ctx, f.mirror);
      const afterFirst = count(f, "events");
      syncMirror(f.ctx, f.mirror);
      expect(count(f, "entries")).toBe(1);
      expect(count(f, "events")).toBe(afterFirst);
      expect(f.db.prepare("SELECT body FROM entries").get()).toEqual({ body });
      expect(readFileSync(file, "utf8")).toContain(`\n${body}\n`);
    }), { numRuns: 25 });
  });

  it("restores a deleted mirror file and records an archive request", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    rmSync(join(f.mirror, state.path));
    const result = syncMirror(f.ctx, f.mirror);
    expect(result.archiveRequests).toBe(1);
    expect(existsSync(join(f.mirror, state.path))).toBe(true);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM archive_requests").get() as { n: number }).n).toBe(1);
    const entryId = (f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string }).entry_id;
    confirmArchiveRequest(f.ctx, entryId);
    expect(f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(entryId)).toEqual({ status: "archived" });
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM archive_requests").get() as { n: number }).n).toBe(0);
    expect(f.db.prepare("SELECT op FROM events ORDER BY origin_seq DESC LIMIT 1").get()).toEqual({ op: "status" });
  });

  it("imports a new file once when moving it to its canonical path fails (#83)", () => {
    const f = fixture();
    mkdirSync(join(f.mirror, "sample-app"), { recursive: true });
    const source = join(f.mirror, "sample-app", "new-note.md");
    writeFileSync(source, "---\nkind: \"note\"\ntitle: \"Retry note\"\n---\n# Retry note\n\nBody\n");
    // A regular file where the canonical notes/ folder belongs makes mkdir (and the export) fail.
    const blocker = join(f.mirror, "sample-app", "notes");
    writeFileSync(blocker, "not a directory");
    for (let i = 0; i < 3; i++) {
      try { syncMirror(f.ctx, f.mirror); } catch { /* blocked canonical folder */ }
    }
    expect(count(f, "entries")).toBe(1);
    expect(count(f, "events")).toBe(1);
    expect(existsSync(source)).toBe(true);

    rmSync(blocker);
    syncMirror(f.ctx, f.mirror);
    expect(count(f, "entries")).toBe(1);
    expect(count(f, "events")).toBe(1);
    expect(existsSync(source)).toBe(false);
    expect(f.db.prepare("SELECT title FROM entries").get()).toEqual({ title: "Retry note" });
    syncMirror(f.ctx, f.mirror);
    expect(count(f, "entries")).toBe(1);
  });

  it("reuses the first entry when the rename itself fails once (#83)", () => {
    const f = fixture();
    const notes = join(f.mirror, "sample-app", "notes");
    mkdirSync(notes, { recursive: true });
    const source = join(f.mirror, "sample-app", "renamed.md");
    writeFileSync(source, "---\nkind: \"note\"\ntitle: \"Rename retry\"\n---\n# Rename retry\n\nBody\n");
    // A read-only notes/ folder lets mkdir succeed but makes the rename into it fail.
    chmodSync(notes, 0o555);
    try {
      try { syncMirror(f.ctx, f.mirror); } catch { /* read-only canonical folder */ }
      expect(existsSync(source)).toBe(true);
      expect(count(f, "entries")).toBe(1);
    } finally {
      chmodSync(notes, 0o755);
    }
    const [first] = f.db.prepare("SELECT entry_id FROM entries").all() as { entry_id: string }[];
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(source)).toBe(false);
    expect(f.db.prepare("SELECT entry_id FROM entries").all()).toEqual([first]);
    expect(count(f, "events")).toBe(1);
  });

  it("imports an identical file put back after a completed import as a new entry (#83)", () => {
    const f = fixture();
    const content = "---\nkind: \"note\"\ntitle: \"Again\"\n---\n# Again\n\nBody\n";
    mkdirSync(join(f.mirror, "sample-app"), { recursive: true });
    const source = join(f.mirror, "sample-app", "again.md");
    writeFileSync(source, content);
    syncMirror(f.ctx, f.mirror);
    const { entry_id: first } = f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string };
    setEntryStatus(f.ctx, formatRef("sample-app", first), "archived");

    writeFileSync(source, content);
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(source)).toBe(false);
    const live = f.db.prepare("SELECT entry_id FROM entries WHERE status = 'active'").all() as { entry_id: string }[];
    expect(live).toHaveLength(1);
    expect(live[0]!.entry_id).not.toBe(first);
    expect(count(f, "entries")).toBe(2);
  });

  it("imports an identical file put back after a failed partial save as a new entry (#83)", () => {
    const f = fixture();
    const content = "---\nkind: \"note\"\ntitle: \"Again\"\n---\n# Again\n\nBody\n";
    mkdirSync(join(f.mirror, "sample-app"), { recursive: true });
    const source = join(f.mirror, "sample-app", "again.md");
    writeFileSync(source, content);
    syncMirror(f.ctx, f.mirror);
    writeFileSync(source, content.replace('"note"', '"not-a-kind"'));
    syncMirror(f.ctx, f.mirror);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(1);

    writeFileSync(source, content);
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(source)).toBe(false);
    expect(count(f, "entries")).toBe(2);
  });

  it("records a skip, not a second entry, when a pending import's entry is archived (#83)", () => {
    const f = fixture();
    mkdirSync(join(f.mirror, "sample-app"), { recursive: true });
    const source = join(f.mirror, "sample-app", "pending.md");
    writeFileSync(source, "---\nkind: \"note\"\ntitle: \"Pending\"\n---\n# Pending\n\nBody\n");
    const blocker = join(f.mirror, "sample-app", "notes");
    writeFileSync(blocker, "not a directory");
    try { syncMirror(f.ctx, f.mirror); } catch { /* blocked canonical folder */ }
    const { entry_id: first } = f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string };
    setEntryStatus(f.ctx, formatRef("sample-app", first), "archived");
    rmSync(blocker);

    syncMirror(f.ctx, f.mirror);
    syncMirror(f.ctx, f.mirror);
    expect(count(f, "entries")).toBe(1);
    expect(existsSync(source)).toBe(true);
    expect(f.db.prepare("SELECT code FROM mirror_skips").get()).toEqual({ code: "NOT_ALLOWED" });
  });

  it("converges to one entry per file however often the move fails (#83, property)", async () => {
    await fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), (blockedCycles) => {
      const f = fixture();
      mkdirSync(join(f.mirror, "sample-app"), { recursive: true });
      const source = join(f.mirror, "sample-app", "flaky.md");
      writeFileSync(source, "---\nkind: \"note\"\ntitle: \"Flaky\"\n---\n# Flaky\n\nBody\n");
      const blocker = join(f.mirror, "sample-app", "notes");
      for (const blocked of blockedCycles) {
        if (blocked && !existsSync(blocker)) writeFileSync(blocker, "not a directory");
        if (!blocked && existsSync(blocker) && !lstatSync(blocker).isDirectory()) rmSync(blocker);
        try { syncMirror(f.ctx, f.mirror); } catch { /* blocked canonical folder */ }
        expect(count(f, "entries")).toBe(1);
      }
      if (existsSync(blocker) && !lstatSync(blocker).isDirectory()) rmSync(blocker);
      syncMirror(f.ctx, f.mirror);
      expect(count(f, "entries")).toBe(1);
      expect(count(f, "events")).toBe(1);
      expect(existsSync(source)).toBe(false);
      f.db.close();
    }), { numRuns: 40 });
  });

  it("creates an entry from a new file in a scope folder", () => {
    const f = fixture();
    const dir = join(f.mirror, "sample-app", "notes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "new-note.md"), "---\nkind: \"note\"\ntitle: \"New mirror note\"\n---\n# New mirror note\n\nCreated in an editor\n");
    const result = syncMirror(f.ctx, f.mirror);
    expect(result.applied).toBe(1);
    expect(f.db.prepare("SELECT title, body FROM entries").get()).toEqual({ title: "New mirror note", body: "Created in an editor" });
    expect(syncMirror(f.ctx, f.mirror).applied).toBe(0);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM entries").get() as { n: number }).n).toBe(1);
  });

  it("records a new file refused for a sealed scope in mirror_skips instead of dropping it silently (#72)", () => {
    const f = fixture();
    const poolId = newId();
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string }).scope_id;
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(poolId, `sealed/${poolId}.db`, new Date().toISOString());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
    const dir = join(f.mirror, "sample-app", "notes");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "new-note.md");
    writeFileSync(file, "---\nkind: \"note\"\n---\n# Sealed note\n\nBody\n");

    expect(syncMirror(f.ctx, f.mirror).applied).toBe(0);
    expect(f.db.prepare("SELECT path, code, attempts FROM mirror_skips").all()).toEqual([{ path: join("sample-app", "notes", "new-note.md"), code: "SCOPE_FORBIDDEN", attempts: 1 }]);
    syncMirror(f.ctx, f.mirror);
    expect(f.db.prepare("SELECT attempts FROM mirror_skips").get()).toEqual({ attempts: 2 });
    expect(checkMirrorSkips(f.db)).toMatchObject({ ok: false, detail: expect.stringMatching(/1 file\(s\) not imported: .*new-note\.md: SCOPE_FORBIDDEN/) });
    expect(existsSync(file)).toBe(true);

    rmSync(file);
    syncMirror(f.ctx, f.mirror);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(0);
    expect(checkMirrorSkips(f.db)).toMatchObject({ ok: true });
  });

  it("sanitizes a skipped file's name in ctxd doctor, on one line (#72, TS-AC-2)", () => {
    const f = fixture();
    const token = "ghp_" + "a".repeat(36);
    f.db.prepare("INSERT INTO mirror_skips (path_key, path, code, reason, first_skipped_at, last_skipped_at) VALUES ('k', ?, 'INVALID_FILE', ?, 't', 't')").run(`sample-app/notes/${token}\nok: fake.md`, "a\u2028b");
    const detail = checkMirrorSkips(f.db).detail;
    expect(detail).not.toContain(token);
    expect(detail).not.toMatch(/[\r\n\u2028\u2029]/);
  });

  it("never stores a secret from a skipped file's name (#72, TS-AC-2)", () => {
    const f = fixture();
    const token = "ghp_" + "b".repeat(36);
    const dir = join(f.mirror, "sample-app", "notes");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${token}.md`);
    writeFileSync(file, "---\nkind: \"not-a-kind\"\n---\nBody\n");
    syncMirror(f.ctx, f.mirror);
    const rows = f.db.prepare("SELECT path, reason FROM mirror_skips").all() as { path: string; reason: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(token);
    syncMirror(f.ctx, f.mirror);
    expect(f.db.prepare("SELECT attempts FROM mirror_skips").get()).toEqual({ attempts: 2 }); // same row, matched by the path hash
    rmSync(file);
    syncMirror(f.ctx, f.mirror);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(0);
  });

  it("keeps one skip row per file even when their redacted names collide (#72)", () => {
    const f = fixture();
    const dir = join(f.mirror, "sample-app", "notes");
    mkdirSync(dir, { recursive: true });
    const a = join(dir, `${"ghp_" + "c".repeat(36)}.md`);
    const b = join(dir, `${"ghp_" + "d".repeat(36)}.md`);
    writeFileSync(a, "---\nkind: \"not-a-kind\"\n---\nBody\n");
    writeFileSync(b, "---\nkind: \"not-a-kind\"\n---\nBody\n");
    syncMirror(f.ctx, f.mirror);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(2);
    rmSync(a);
    syncMirror(f.ctx, f.mirror);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(1);
  });

  it("clears a skip once the file imports (#72)", () => {
    const f = fixture();
    const dir = join(f.mirror, "sample-app", "notes");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "new-note.md");
    writeFileSync(file, "---\nkind: \"not-a-kind\"\n---\n# Bad kind\n\nBody\n");
    syncMirror(f.ctx, f.mirror);
    expect(f.db.prepare("SELECT code FROM mirror_skips").get()).toEqual({ code: "INVALID_FILE" });
    writeFileSync(file, "---\nkind: \"note\"\n---\n# Good kind\n\nBody\n");
    expect(syncMirror(f.ctx, f.mirror).applied).toBe(1);
    expect((f.db.prepare("SELECT COUNT(*) AS n FROM mirror_skips").get() as { n: number }).n).toBe(0);
  });

  it("never exports or mirrors plaintext from a sealed scope", () => {
    const f = fixture(); createNote(f);
    const poolId = newId();
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string }).scope_id;
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(poolId, `sealed/${poolId}.db`, new Date().toISOString());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
    expect(exportMarkdown(f.db, join(f.root, "export"))).toEqual({ written: 0 });
    expect(syncMirror(f.ctx, f.mirror).written).toBe(0);
    expect(existsSync(f.mirror)).toBe(false);
  });

  it("removes stale plaintext and tracking when a tracked entry becomes sealed", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const file = join(f.mirror, state.path);
    const poolId = newId();
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'sample-app'").get() as { scope_id: string }).scope_id;
    f.db.prepare("INSERT INTO pools (pool_id, name, storage, sealed_file, created_at) VALUES (?, 'pool-private', 'sealed', ?, ?)").run(poolId, `sealed/${poolId}.db`, new Date().toISOString());
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES (?, ?, 'write')").run(poolId, scopeId);
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files").get()).toEqual({ n: 0 });
  });

  it("honors live mirror disablement and rejects symlink traversal", () => {
    const f = fixture(); createNote(f);
    f.ctx.flags = new Map([["mirror", false]]);
    expect(syncMirror(f.ctx, f.mirror)).toEqual({ written: 0, applied: 0, conflicts: 0, archiveRequests: 0 });
    const input = join(f.root, "input"); mkdirSync(input);
    const outside = join(f.root, "outside.md"); writeFileSync(outside, "# Outside\n\nBody\n");
    symlinkSync(outside, join(input, "linked.md"));
    expect(() => importMarkdown(f.ctx, input, "sample-app", true)).toThrow(/Symbolic links/);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 1 });
  });

  it("preflights sanitizer warnings and requires confirmation before import writes", () => {
    const f = fixture();
    const input = join(f.root, "warning-input"); mkdirSync(input);
    writeFileSync(join(input, "note.md"), "# Import\n\nKeep <private>remove me</private> text\n");
    const before = f.db.prepare("SELECT COUNT(*) AS n FROM events").get();
    const preview = importMarkdown(f.ctx, input, "sample-app", false);
    expect(preview).toMatchObject({ imported: 0, confirmationRequired: true });
    expect(preview.warnings).toHaveLength(1);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before);
    expect(importMarkdown(f.ctx, input, "sample-app", false, true)).toMatchObject({ imported: 1, confirmationRequired: false });
  });
});

describe("mirror paths stay inside the mirror directory (issue 68)", () => {
  // FS-AC-11
  it("refuses to export an entry whose stored scope name would escape the output directory", () => {
    const f = fixture(); createNote(f);
    // A row stored before scope names were validated, or by a peer before materialize checked them.
    f.db.prepare("UPDATE scopes SET name = '../escape' WHERE name = 'sample-app'").run();
    expect(() => exportMarkdown(f.db, join(f.root, "export"))).toThrow(/escapes the mirror directory/);
    expect(existsSync(join(f.root, "escape"))).toBe(false);
  });

  // FS-AC-9
  it("refuses to write a mirror file for a slug containing ../", () => {
    const f = fixture(); createNote(f);
    f.db.prepare("UPDATE entries SET slug = '../../../escaped'").run();
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/escapes the mirror directory/);
    expect(existsSync(join(f.root, "escaped.md"))).toBe(false);
  });

  // FS-AC-9
  it("refuses to unlink a tracked path outside the mirror directory", () => {
    const f = fixture(); const { id } = createNote(f) as { id: string };
    const victim = join(f.root, "victim.md"); writeFileSync(victim, "keep me\n");
    f.db.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(id);
    f.db.prepare("INSERT INTO mirror_files (path, entry_id, content_rev, file_hash, written_at) VALUES ('../victim.md', ?, 'r', 'h', ?)").run(id, new Date().toISOString());
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/escapes the mirror directory/);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
  });

  // FS-AC-11
  it("refuses to write through a symlinked folder inside the output directory", () => {
    const f = fixture(); createNote(f);
    const outside = join(f.root, "outside"); mkdirSync(outside);
    const out = join(f.root, "export");
    mkdirSync(join(out, "sample-app"), { recursive: true });
    symlinkSync(outside, join(out, "sample-app", "notes"));
    expect(() => exportMarkdown(f.db, out)).toThrow(/Symbolic links are not allowed in the mirror/);
    expect(readdirSync(outside)).toEqual([]);
  });

  // FS-AC-9: the import's move of a new file to its canonical path goes through the same check.
  it("refuses to move an imported file to a canonical path outside the mirror directory (FS-AC-9)", () => {
    const f = fixture(); syncMirror(f.ctx, f.mirror);
    // A stored slug that escapes, as a corrupted row would carry; the local write path cannot make one (FS-AC-7).
    f.db.exec("CREATE TEMP TRIGGER escape_slug AFTER INSERT ON entries BEGIN UPDATE entries SET slug = '../../../escaped' WHERE entry_id = NEW.entry_id; END");
    const source = join(f.mirror, "sample-app", "new-note.md");
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, "# New note\n\nImported body\n");
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/escapes the mirror directory/);
    expect(existsSync(join(f.root, "escaped.md"))).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("# New note\n\nImported body\n");
    const skip = f.db.prepare("SELECT code, reason FROM mirror_skips").get() as { code: string; reason: string };
    expect(skip).toMatchObject({ code: "NOT_ALLOWED" });
    expect(skip.reason).toMatch(/escapes the mirror directory/);
  });

  // FS-AC-10
  it("refuses to write a tracked file that has been replaced by a symlink to a file outside the mirror (FS-AC-10)", () => {
    const f = fixture(); const { id, rev } = createNote(f) as { id: string; rev: string }; syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const victim = join(f.root, "victim.md"); writeFileSync(victim, "keep me\n");
    rmSync(join(f.mirror, state.path));
    symlinkSync(victim, join(f.mirror, state.path));
    // A change in ctxd, so the next cycle rewrites the entry's file.
    writeEntry(f.ctx, { scope: "sample-app", kind: "note", title: "Mirror entry", body: "Changed in ctxd", id, expected_rev: rev, request_id: newId() } as never);
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/Symbolic links are not allowed in the mirror/);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
    expect(lstatSync(join(f.mirror, state.path)).isSymbolicLink()).toBe(true);
  });

  // FS-AC-10
  it("refuses to unlink a tracked file through a symlinked folder inside the mirror", () => {
    const f = fixture(); const { id } = createNote(f) as { id: string }; syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    const outside = join(f.root, "outside"); mkdirSync(outside);
    const victim = join(outside, state.path.split("/").pop()!); writeFileSync(victim, "keep me\n");
    rmSync(join(f.mirror, "sample-app", "notes"), { recursive: true });
    symlinkSync(outside, join(f.mirror, "sample-app", "notes"));
    f.db.prepare("UPDATE entries SET status = 'deleted' WHERE entry_id = ?").run(id);
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/Symbolic links are not allowed in the mirror/);
    expect(readFileSync(victim, "utf8")).toBe("keep me\n");
  });
});

describe("journal mirror files (#99)", () => {
  function journalFixture() {
    const f = fixture();
    const result = writeEntry(f.ctx, { scope: "sample-app", kind: "journal", significance: "routine", title: "Journal entry", body: "Original body", request_id: newId() } as never);
    if ("held" in result) throw new Error("unexpected held write");
    syncMirror(f.ctx, f.mirror);
    // Read from mirror_files rather than computed: the journal date uses the local time zone.
    const { path } = f.db.prepare("SELECT path FROM mirror_files").get() as { path: string };
    return { ...f, path, file: join(f.mirror, path) };
  }
  const body = (f: ReturnType<typeof fixture>) => (f.db.prepare("SELECT body FROM entries").get() as { body: string }).body;

  it("names a journal entry's mirror file <day>--<slug>.md", () => {
    const f = journalFixture();
    expect(f.path).toMatch(/^sample-app[/\\]journal[/\\]\d{4}[/\\]\d{2}[/\\]\d{2}--[a-z0-9-]+\.md$/);
    expect(existsSync(f.file)).toBe(true);
  });

  it("keeps an edit to a tracked journal file in a separate conflict copy (#99)", () => {
    const f = journalFixture();
    writeFileSync(f.file, readFileSync(f.file, "utf8").replace("Original body", "Edited journal body"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 1 });
    expect(body(f)).toBe("Original body");
    expect(readFileSync(f.file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited journal body");
    expect(readFileSync(f.file, "utf8")).toContain("Original body");
    expect(f.db.prepare("SELECT path FROM mirror_conflicts").all()).toEqual([{ path: f.path }]);
  });

  it("reads back an edited journal file that was written but not tracked (#99)", () => {
    const f = journalFixture();
    f.db.prepare("DELETE FROM mirror_files").run();
    writeFileSync(f.file, readFileSync(f.file, "utf8").replace("Original body", "Edited journal body"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1 });
    expect(readFileSync(f.file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited journal body");
    expect(body(f)).toBe("Original body");
  });

  /** Moves the tracked journal file to its pre-#99 name, `<day>.md--<slug>`. */
  function toLegacy(f: ReturnType<typeof journalFixture>): string {
    const legacy = f.path.replace(/(\d{2})--([a-z0-9-]+)\.md$/, "$1.md--$2");
    expect(legacy).not.toBe(f.path);
    renameSync(f.file, join(f.mirror, legacy));
    f.db.prepare("UPDATE mirror_files SET path = ? WHERE path = ?").run(legacy, f.path);
    return legacy;
  }

  it("moves a journal file tracked under its old name to the new name (#99)", () => {
    const f = journalFixture();
    const legacy = toLegacy(f);
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(join(f.mirror, legacy))).toBe(false);
    expect(existsSync(f.file)).toBe(true);
    expect(f.db.prepare("SELECT path FROM mirror_files").all()).toEqual([{ path: f.path }]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM archive_requests").get()).toEqual({ n: 0 });
  });

  // FS-AC-10: the rename to the new name refuses a target that is a symbolic link, even a dangling one.
  it("refuses to rename a journal file under its old name onto a symlink pointing outside the mirror (FS-AC-10)", () => {
    const f = journalFixture();
    const legacy = toLegacy(f);
    const outside = join(f.root, "outside"); mkdirSync(outside);
    const victim = join(outside, "victim.md");
    symlinkSync(victim, f.file); // dangling: existsSync is false, so only the link check stops the rename
    expect(() => syncMirror(f.ctx, f.mirror)).toThrow(/Symbolic links are not allowed in the mirror/);
    // An unguarded rename would replace the link with the file; the link and the legacy file both stay.
    expect(lstatSync(f.file).isSymbolicLink()).toBe(true);
    expect(existsSync(victim)).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
    expect(readFileSync(join(f.mirror, legacy), "utf8")).toContain("Original body");
  });

  it("moves a journal file under its old name and keeps its edit as a conflict copy (#99)", () => {
    const f = journalFixture();
    const legacy = toLegacy(f);
    const legacyFile = join(f.mirror, legacy);
    writeFileSync(legacyFile, readFileSync(legacyFile, "utf8").replace("Original body", "Edited legacy body"));
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1 });
    expect(readFileSync(f.file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited legacy body");
    expect(existsSync(`${legacyFile}.conflict.md`)).toBe(false);
    expect(existsSync(legacyFile)).toBe(false);
    expect(f.db.prepare("SELECT path FROM mirror_conflicts").all()).toEqual([{ path: f.path }]);
    expect(readFileSync(f.file, "utf8")).toContain("Original body");
    expect(body(f)).toBe("Original body");
  });

  it("finishes moving a journal file whose tracking moved before a stop (#99)", () => {
    const f = journalFixture();
    const legacyFile = join(f.mirror, toLegacy(f));
    writeFileSync(legacyFile, readFileSync(legacyFile, "utf8").replace("Original body", "Edited legacy body"));
    f.db.prepare("UPDATE mirror_files SET path = ?").run(f.path); // the stop came before the rename
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: 1, archiveRequests: 0 });
    expect(existsSync(legacyFile)).toBe(false);
    expect(readFileSync(f.file.replace(/\.md$/, ".conflict.md"), "utf8")).toContain("Edited legacy body");
    expect(f.db.prepare("SELECT path FROM mirror_conflicts").all()).toEqual([{ path: f.path }]);
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0 });
  });

  it("reconciles an untracked journal file under its old name at its new name (#99)", () => {
    for (const edited of [false, true]) {
      const f = journalFixture();
      const legacyFile = join(f.mirror, toLegacy(f));
      f.db.prepare("DELETE FROM mirror_files").run();
      if (edited) writeFileSync(legacyFile, readFileSync(legacyFile, "utf8").replace("Original body", "Edited legacy body"));
      expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ conflicts: edited ? 1 : 0 });
      expect(existsSync(legacyFile)).toBe(false);
      const conflict = f.file.replace(/\.md$/, ".conflict.md");
      expect(existsSync(conflict)).toBe(edited);
      if (edited) expect(readFileSync(conflict, "utf8")).toContain("Edited legacy body");
      expect(readFileSync(f.file, "utf8")).toContain("Original body");
      expect(f.db.prepare("SELECT path FROM mirror_files").all()).toEqual([{ path: f.path }]);
      expect(body(f)).toBe("Original body");
    }
  });

  it("removes an untracked journal file under its old name once its entry is purged (#99, #91)", () => {
    const f = journalFixture();
    const legacyFile = join(f.mirror, toLegacy(f));
    f.db.prepare("DELETE FROM mirror_files").run();
    const { entry_id: id } = f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string };
    purgeEntry(f.ctx, formatRef("sample-app", id), "test");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(legacyFile)).toBe(false);
    expect(existsSync(f.file)).toBe(false);
  });

  it("converges after moving a journal file from its old name, whatever its tracking, edit and stop point (#99, property)", async () => {
    await fc.assert(fc.property(fc.constantFrom("tracked", "untracked", "moved-row"), fc.boolean(), fc.boolean(), fc.nat({ max: 2 }), (tracking, edited, oldConflict, extraCycles) => {
      const f = journalFixture();
      const legacy = toLegacy(f);
      const legacyFile = join(f.mirror, legacy);
      if (edited) writeFileSync(legacyFile, readFileSync(legacyFile, "utf8").replace("Original body", "Edited legacy body"));
      if (tracking === "untracked") f.db.prepare("DELETE FROM mirror_files").run();
      if (tracking === "moved-row") f.db.prepare("UPDATE mirror_files SET path = ?").run(f.path); // a stop before the rename
      if (oldConflict) {
        // A review item left by the pre-#99 bug, whose copy was the file itself.
        const { entry_id: id } = f.db.prepare("SELECT entry_id FROM entries").get() as { entry_id: string };
        f.db.prepare("INSERT INTO mirror_conflicts (path, entry_id, file_rev, current_rev, reason, created_at) VALUES (?, ?, NULL, '1', 'old', ?)").run(legacy, id, new Date().toISOString());
      }
      const events = count(f, "events");
      expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: edited ? 1 : 0, archiveRequests: 0 });
      for (let i = 0; i < extraCycles; i++) expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0, archiveRequests: 0 });
      expect(count(f, "events")).toBe(events);
      expect(existsSync(legacyFile)).toBe(false);
      expect(readFileSync(f.file, "utf8")).toContain("Original body");
      const conflict = f.file.replace(/\.md$/, ".conflict.md");
      expect(existsSync(conflict)).toBe(edited);
      if (edited) expect(readFileSync(conflict, "utf8")).toContain("Edited legacy body");
      expect(f.db.prepare("SELECT path FROM mirror_conflicts").all()).toEqual(edited ? [{ path: f.path }] : []);
      expect(f.db.prepare("SELECT path FROM mirror_files").all()).toEqual([{ path: f.path }]);
      expect(body(f)).toBe("Original body");
    }), { numRuns: 30 });
  });

  it("maps a ctxd:// path to its mirror path (#99)", () => {
    expect(mirrorRelativePath("ctxd://s/journal/2026/11/25.md#abc-123456")).toBe("s/journal/2026/11/25--abc-123456.md");
    expect(mirrorRelativePath("ctxd://s/notes/x-123456.md")).toBe("s/notes/x-123456.md");
  });
});

describe("purged entries' mirror files (#204)", () => {
  it("CH-AC-4: deletes a tracked file of a purged entry at its old slug path, writing nothing at the placeholder path (#204)", () => {
    const f = fixture(); createNote(f); syncMirror(f.ctx, f.mirror);
    const state = f.db.prepare("SELECT path, entry_id FROM mirror_files").get() as { path: string; entry_id: string };
    const file = join(f.mirror, state.path);
    expect(existsSync(file)).toBe(true);
    purgeEntry(f.ctx, state.entry_id, "test");
    syncMirror(f.ctx, f.mirror);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dirname(file), `purged-${state.entry_id.toLowerCase()}.md`))).toBe(false);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM mirror_files WHERE entry_id = ?").get(state.entry_id)).toEqual({ n: 0 });
  });
});

describe("Markdown export redaction (TS-9)", () => {
  it("TS-9: the export removes a <private> block, but the mirror keeps it as stored so it round trips", () => {
    const f = fixture();
    const result = writeEntry(f.ctx, { scope: "sample-app", kind: "note", title: "Mirror entry", body: "Original body", request_id: newId() } as never);
    if ("held" in result) throw new Error("unexpected held write");
    // Stored text that agent writes would sanitize, as an older node could have written it.
    f.db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run("Before <private>kept local</private> after", result.id);
    exportMarkdown(f.db, join(f.root, "export"));
    const name = `${(f.db.prepare("SELECT slug FROM entries").get() as { slug: string }).slug}.md`;
    const exportedText = readFileSync(join(f.root, "export", "sample-app", "notes", name), "utf8");
    expect(exportedText).toContain("Before [private content removed] after");
    expect(syncMirror(f.ctx, f.mirror).written).toBe(1);
    const mirrorText = readFileSync(join(f.mirror, "sample-app", "notes", name), "utf8");
    expect(mirrorText).toContain("Before <private>kept local</private> after");
    const before = count(f, "events");
    expect(syncMirror(f.ctx, f.mirror)).toMatchObject({ applied: 0, conflicts: 0 });
    expect(count(f, "events")).toBe(before);
    expect((f.db.prepare("SELECT body FROM entries").get() as { body: string }).body).toBe("Before <private>kept local</private> after");
  });
});
