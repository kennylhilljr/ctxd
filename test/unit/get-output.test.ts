import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import type { RequestContext } from "../../src/server/context.js";
import { contextGet } from "../../src/tools/get.js";

/** context_get output (contract 8.2): provenance line (TS-3), links, siblings and related entries (KM-4, SK-8). */

type Out = Record<string, any>;

function setup() {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-get-output-")), "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  const scope = (name: string): string => {
    const id = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(id, name, at);
    return id;
  };
  const notes = scope("notes");
  scope("private-a");
  const client = (name: string, vendor: string): string => {
    const id = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, vendor, nodeId, newId(), at);
    return id;
  };
  const human = client("human", "human");
  const agent = client("codex@laptop", "openai");
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(at);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agent}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notes);

  const clock = new HlcClock(nodeId);
  const write = (input: Record<string, unknown>, clientId = human): { id: string; ref: string } =>
    writeEntry({ db, clock, nodeId, clientId }, { scope: "notes", kind: "fact", body: "Body.", request_id: newId(), ...input } as never) as never;
  const ctx: RequestContext = { db, clock, nodeId, clientId: agent, clientName: "codex@laptop", vendor: "openai", assumedPools: ["pool-dev"] };
  const get = (ids: string[], related = false, max_tokens = 8000): { entries: Out[]; truncated: boolean } =>
    contextGet(ctx, { ids, related, max_tokens }) as never;
  return { db, write, get, agent };
}

describe("context_get provenance line (TS-3)", () => {
  it("puts the provenance line before every returned body", () => {
    const f = setup();
    const a = f.write({ kind: "decision", title: "Use SQLite" }, f.agent);
    const [entry] = f.get([a.id]).entries;
    expect(entry!.provenance).toMatch(new RegExp(`^\\[${a.ref} \\| decision \\| proposed \\| by codex@laptop \\| \\d{4}-\\d{2}-\\d{2}\\]$`));
    const keys = Object.keys(entry!);
    expect(keys.indexOf("provenance")).toBeLessThan(keys.indexOf("body"));
  });
});

describe("context_get links and siblings (KM-4)", () => {
  it("lists live outbound links, and an unreadable target only as a restricted ref", () => {
    const f = setup();
    const target = f.write({ title: "Readable target" });
    const secret = f.write({ scope: "private-a", title: "Hidden target" });
    const gone = f.write({ title: "Unlinked target" });
    const a = f.write({
      title: "Source",
      links: [
        { type: "relates_to", ref: target.ref, note: "see also" },
        { type: "implements", ref: secret.ref, note: "hidden note" },
        { type: "blocks", ref: secret.ref },
        { type: "points_to", ref: "file:src/db.ts" },
        { type: "derived_from", ref: gone.ref },
      ],
    });
    f.db.prepare("UPDATE relations SET removed_event = 'removed' WHERE entry_id = ? AND type = 'derived_from'").run(a.id);
    const [entry] = f.get([a.id]).entries;
    expect(entry!.links).toEqual([
      { type: "relates_to", ref: target.ref, note: "see also" },
      { ref: secret.ref, restricted: true },
      { type: "points_to", ref: "file:src/db.ts" },
    ]);
    expect(entry).not.toHaveProperty("siblings");
    expect(f.get([target.id]).entries[0]!.links).toEqual([]);
  });

  it("lists the entry's siblings", () => {
    const f = setup();
    const a = f.write({ title: "Edited twice" });
    f.db.prepare("INSERT INTO entry_siblings (entry_id, part, rev, event_id, reason) VALUES (?, 'content', '2-losing', ?, 'conflict')").run(a.id, newId());
    expect(f.get([a.id]).entries[0]!.siblings).toEqual([{ part: "content", rev: "2-losing", reason: "conflict" }]);
  });
});

describe("context_get related entries (KM-4)", () => {
  it("includes one-hop inbound links, and ignores removed ones and further hops", () => {
    const f = setup();
    const a = f.write({ title: "Center" });
    const b = f.write({ title: "Points here", links: [{ type: "implements", ref: a.ref }] });
    f.write({ title: "Two hops away", links: [{ type: "relates_to", ref: b.ref }] });
    const removed = f.write({ title: "Removed link", links: [{ type: "relates_to", ref: a.ref }] });
    f.db.prepare("UPDATE relations SET removed_event = 'removed' WHERE entry_id = ?").run(removed.id);
    const [entry] = f.get([a.id], true).entries;
    expect(entry!.related).toEqual([
      { ref: b.ref, type: "implements", direction: "inbound", kind: "fact", title: "Points here", summary: expect.any(String), status: "active" },
    ]);
  });

  it("shows an inbound link from an unreadable scope as a restricted ref only", () => {
    const f = setup();
    const a = f.write({ title: "Center" });
    const secret = f.write({
      scope: "private-a",
      kind: "lesson",
      title: "Hidden inbound",
      links: [
        { type: "relates_to", ref: a.ref },
        { type: "blocks", ref: a.ref },
      ],
    });
    const out = f.get([a.id], true);
    expect(out.entries[0]!.related).toEqual([{ ref: secret.ref, restricted: true }]);
    expect(JSON.stringify(out)).not.toContain("Hidden inbound");
  });

  it("hides another agent's proposed skill that links here (SK-AC-3)", () => {
    const f = setup();
    const a = f.write({ title: "Center" });
    const skill = f.write({ kind: "skill", title: "draft-steps", body: "---\nname: draft-steps\ndescription: Draft.\n---\nSteps." });
    f.db.prepare("UPDATE entries SET status = 'proposed' WHERE entry_id = ?").run(skill.id);
    f.db.prepare("INSERT INTO relations (link_id, entry_id, type, target, added_event) VALUES (?, ?, 'relates_to', ?, ?)").run(newId(), skill.id, a.ref, newId());
    expect(f.get([a.id], true).entries[0]).not.toHaveProperty("related");
  });

  it("cuts related entries to fit max_tokens", () => {
    const f = setup();
    const a = f.write({ title: "Popular" });
    for (let i = 0; i < 30; i++) f.write({ title: `Linker ${i}`, links: [{ type: "relates_to", ref: a.ref }] });
    const out = f.get([a.id], true, 500);
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(2000);
  });
});

describe("context_get lessons of a skill (SK-8)", () => {
  it("lists the readable lessons related to a fetched skill, without asking for related", () => {
    const f = setup();
    const skill = f.write({ kind: "skill", title: "release-steps", body: "---\nname: release-steps\ndescription: Release.\n---\nSteps." });
    const inbound = f.write({ kind: "lesson", title: "Tag after tests", links: [{ type: "relates_to", ref: skill.ref }] });
    f.write({ title: "Not a lesson", links: [{ type: "relates_to", ref: skill.ref }] });
    f.write({ scope: "private-a", kind: "lesson", title: "Hidden lesson", links: [{ type: "relates_to", ref: skill.ref }] });
    const old = f.write({ kind: "lesson", title: "Old lesson", links: [{ type: "relates_to", ref: skill.ref }] });
    f.db.prepare("UPDATE entries SET status = 'archived' WHERE entry_id = ?").run(old.id);
    for (const id of [skill.id, "skill:release-steps", "ctxd://notes/skills/release-steps/SKILL.md"]) {
      const [entry] = f.get([id]).entries;
      expect(entry!.related).toEqual([expect.objectContaining({ ref: inbound.ref, kind: "lesson", direction: "inbound" })]);
    }
  });
});
