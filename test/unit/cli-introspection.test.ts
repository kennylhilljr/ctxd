import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { printBrief } from "../../src/cli/brief.js";
import { printHistory } from "../../src/cli/history.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { purgeEntry } from "../../src/store/purge.js";
import { printShow } from "../../src/cli/show.js";
import { printStats } from "../../src/cli/stats.js";
import { printLs } from "../../src/cli/ls.js";
import { printTree } from "../../src/cli/tree.js";
import { printRead } from "../../src/cli/read.js";

function freshDb(): Database.Database {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-cli-")), "ctxd.db");
  return openDatabase(path, { create: true });
}

function now(): string {
  return new Date().toISOString();
}

interface Fixture {
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
}

function setup(): Fixture {
  const db = freshDb();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), now());
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(
    humanId,
    nodeId,
    newId(),
    now(),
  );
  return { db, clock: new HlcClock(nodeId), nodeId, humanId };
}

function writeCtx(f: Fixture, clientId: string): WriteContext {
  return { db: f.db, clock: f.clock, nodeId: f.nodeId, clientId };
}

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("ctxd brief (CLI)", () => {
  it("prints the scope header and the brief body", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "status", title: "S", body: "On track.", request_id: newId() } as never);
    printBrief(f.db, "notes", "normal");
    expect(lines.join("\n")).toContain("Scope: notes");
    expect(lines.join("\n")).toContain("On track.");
  });
});

describe("ctxd history (CLI)", () => {
  it("prints one line per event, oldest first", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v2", id: created.id, expected_rev: created.rev, request_id: newId() } as never);

    printHistory(f.db, created.ref);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("create");
    expect(lines[1]).toContain("update");
  });

  // KM-AC-3
  it("KM-AC-3: shows every change to an entry with its author, machine and prior value", () => {
    const f = setup();
    const node2 = newId();
    f.db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'mini', 'home', ?)").run(node2, now());
    const agentId = newId();
    f.db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'codex@laptop', 'openai', ?, ?, ?)").run(
      agentId,
      node2,
      newId(),
      now(),
    );
    const notes = f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string };
    f.db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(now());
    f.db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
    f.db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(notes.scope_id);
    const longBody = `${"v1 ".repeat(60)}end-of-v1`;
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: longBody, request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    const startStatus = (f.db.prepare("SELECT status FROM entries WHERE entry_id = ?").get(created.id) as { status: string }).status;
    const createHlc = (f.db.prepare("SELECT hlc FROM events WHERE entry_id = ? AND op = 'create'").get(created.id) as { hlc: string }).hlc;
    const clock2 = new HlcClock(node2);
    clock2.receive(createHlc);
    const updated = writeEntry({ db: f.db, clock: clock2, nodeId: node2, clientId: agentId }, {
      scope: "notes",
      kind: "note",
      title: "N2",
      body: "v2",
      id: created.id,
      expected_rev: created.rev,
      request_id: newId(),
    } as never);
    if ("held" in updated) throw new Error("unexpected hold");
    const updateHlc = (f.db.prepare("SELECT hlc FROM events WHERE entry_id = ? AND op = 'update'").get(created.id) as { hlc: string }).hlc;
    f.clock.receive(updateHlc);
    setEntryStatus(writeCtx(f, f.humanId), created.ref, "archived");

    printHistory(f.db, created.ref);
    const events = f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE entry_id = ?").get(created.id) as { n: number };
    expect(lines).toHaveLength(events.n);
    expect(lines).toHaveLength(3);
    const prior = (line: string): string => line.slice(line.indexOf("  was ") + 2);
    expect(lines[0]).toMatch(/create .* by human .* on air /);
    expect(prior(lines[0])).toBe("was (none)");
    expect(lines[1]).toMatch(/update .* by codex@laptop .* on mini /);
    expect(lines[1]).toContain('"title":"N2"');
    expect(prior(lines[1])).toMatch(/^was \{/);
    expect(prior(lines[1])).toContain('"title":"N"');
    expect(prior(lines[1])).toContain(`"body":"${longBody}"`); // the whole prior value, not a truncated one
    expect(lines[2]).toMatch(/status .* by human .* on air /);
    expect(lines[2]).toContain('"status":"archived"');
    expect(prior(lines[2])).toBe(`was {"status":"${startStatus}"}`);
  });

  // KM-AC-3: a synced machine is known only as a peer bound to its node id, never as a nodes row.
  it("KM-AC-3: names a synced machine by its peer name, and falls back to the node id when unknown", () => {
    const f = setup();
    const peerNode = newId();
    f.db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, created_at, remote_node_id) VALUES (?, 'laptop', 'https://laptop.example/ctxd-sync', 'roaming', ?, ?, ?)",
    ).run(newId(), newId(), now(), peerNode);
    const unknownNode = newId();
    const created = writeEntry({ ...writeCtx(f, f.humanId), nodeId: peerNode }, { scope: "notes", kind: "note", title: "N", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    writeEntry({ ...writeCtx(f, f.humanId), nodeId: unknownNode }, { scope: "notes", kind: "note", title: "N2", id: created.id, expected_rev: created.rev, request_id: newId() } as never);

    printHistory(f.db, created.ref);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/create .* on laptop /);
    expect(lines[1]).toContain(` on ${unknownNode} `);
  });

  // KM-AC-3
  it("KM-AC-3: a purged entry's earlier events show (purged) with no prior value", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Secret plan", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Secret plan 2", body: "v2", id: created.id, expected_rev: created.rev, request_id: newId() } as never);
    purgeEntry(writeCtx(f, f.humanId), created.ref, "test");

    lines.length = 0;
    printHistory(f.db, created.ref);
    const content = lines.filter((l) => /^\S+\s+(create|update)\s/.test(l));
    expect(content).toHaveLength(2);
    for (const l of content) {
      expect(l.endsWith("(purged)")).toBe(true);
      expect(l).not.toContain("was ");
    }
    expect(lines.join("\n")).not.toContain("Secret plan");
  });
});

describe("ctxd show (CLI)", () => {
  it("shows the current entry without --as-of", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Original", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Updated", id: created.id, expected_rev: created.rev, request_id: newId() } as never);

    printShow(f.db, created.ref);
    expect(lines.join("\n")).toContain("title: Updated");
  });

  it("reconstructs the entry's state as of a time before the update", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Original", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    const updated = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "Updated", id: created.id, expected_rev: created.rev, request_id: newId() } as never);
    if ("held" in updated) throw new Error("unexpected hold");
    // Both writes can land in the same millisecond in a fast test run; push the update's
    // received_at safely into the future so "between" reliably separates the two.
    f.db.prepare("UPDATE events SET received_at = ? WHERE op = 'update' AND entry_id = ?").run(new Date(Date.now() + 3600_000).toISOString(), created.id);
    const between = new Date(Date.now() + 1800_000).toISOString();

    printShow(f.db, created.ref, between);
    expect(lines.join("\n")).toContain("title: Original");
    expect(lines.join("\n")).not.toContain("title: Updated");
  });

  it("reports NOT_FOUND for a time before the entry existed", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    expect(() => printShow(f.db, created.ref, "2000-01-01")).toThrow(/did not exist/);
  });

  it("--why prints the importance score and its four parts (SPEC 11.3)", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    printShow(f.db, created.ref, undefined, true);
    const out = lines.join("\n");
    expect(out).toContain("importance");
    expect(out).toContain("weight");
    expect(out).toContain("links");
    expect(out).toContain("recency");
    expect(out).toContain("use");
  });

  it("omits --why's line when --why is not given", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "v1", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");

    printShow(f.db, created.ref);
    expect(lines.join("\n")).not.toContain("importance");
  });
});

describe("ctxd read/show superseded_by (CLI, KM-AC-2)", () => {
  function supersedeTwice(f: Fixture): { id: string; ref: string }[] {
    const out: { id: string; ref: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const created = writeEntry(writeCtx(f, f.humanId), {
        scope: "notes",
        kind: "decision",
        title: `Step ${i}`,
        body: `Body ${i}.`,
        ...(i ? { supersedes: out[i - 1]!.ref } : {}),
        request_id: newId(),
      } as never);
      if ("held" in created) throw new Error("unexpected hold");
      out.push({ id: created.id, ref: created.ref });
    }
    return out;
  }

  it("KM-AC-2: read prints the original entry and the end of its replacement chain", () => {
    const f = setup();
    const [first, , last] = supersedeTwice(f);
    for (const id of [first!.ref, first!.id]) {
      lines = [];
      printRead(f.db, id);
      const out = lines.join("\n");
      expect(out).toContain("Title: Step 0");
      expect(out).toContain("Body 0.");
      expect(out).toContain(`Superseded by: ${last!.ref}`);
    }
  });

  it("KM-AC-2: show prints the end of the replacement chain for the current state only", () => {
    const f = setup();
    const [first, second, last] = supersedeTwice(f);
    printShow(f.db, first!.ref);
    expect(lines.join("\n")).toContain(`superseded by: ${last!.ref}`);
    expect(lines.join("\n")).toContain("title: Step 0");
    lines = [];
    printShow(f.db, last!.ref);
    expect(lines.join("\n")).not.toContain("superseded by");
    lines = [];
    printShow(f.db, second!.id, new Date(Date.now() + 3600_000).toISOString());
    expect(lines.join("\n")).not.toContain("superseded by");
  });
});

describe("ctxd stats (CLI)", () => {
  it("prints nothing recorded when tool_metrics is empty", () => {
    const f = setup();
    printStats(f.db);
    expect(lines.join("\n")).toContain("No tool calls recorded yet.");
  });

  it("aggregates recorded tool_metrics rows by tool and client", () => {
    const f = setup();
    f.db
      .prepare("INSERT INTO tool_metrics (at, client_id, tool, scope_id, chars, est_tokens, truncated) VALUES (?, ?, 'context_search', NULL, 100, 25, 0)")
      .run(now(), f.humanId);
    f.db
      .prepare("INSERT INTO tool_metrics (at, client_id, tool, scope_id, chars, est_tokens, truncated) VALUES (?, ?, 'context_search', NULL, 200, 50, 1)")
      .run(now(), f.humanId);

    printStats(f.db);
    const row = lines.find((l) => l.includes("context_search"));
    expect(row).toContain("human");
    expect(row).toMatch(/2\s/);
  });
});

describe("ctxd ls/tree/read (CLI, reusing context_get)", () => {
  it("ls lists a kind-folder's entries", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "D", body: "Chose option A.", request_id: newId() } as never);
    printLs(f.db, "ctxd://notes/decisions/");
    expect(lines[0]).toContain("ctxd://notes/decisions/");
    expect(lines.some((l) => l.includes("Chose option A."))).toBe(true);
  });

  it("read prints an entry's full body by ctxd: reference", () => {
    const f = setup();
    const created = writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "note", title: "N", body: "Full body text.", request_id: newId() } as never);
    if ("held" in created) throw new Error("unexpected hold");
    printRead(f.db, created.ref);
    expect(lines.join("\n")).toContain("Full body text.");
  });

  it("read prints a folder overview given a valid path", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "D", body: "x", request_id: newId() } as never);
    printRead(f.db, "ctxd://notes/decisions/");
    expect(lines[0]).toContain("ctxd://notes/decisions/");
  });

  it("tree walks the root into scopes without crashing", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "D", body: "x", request_id: newId() } as never);
    printTree(f.db, "ctxd://", 2);
    expect(lines.join("\n")).toContain("notes");
  });

  // FS-AC-1: the folder list with each folder's one-line summary; the `-L` spelling is in cli-tree.test.ts.
  it("tree of ctxd://_me at depth 2 lists the preference, convention, lesson, skill and journal folders with their summaries (FS-AC-1)", () => {
    const f = setup();
    f.db.prepare("INSERT INTO scopes (scope_id, name, kind, replication, vendor_policy, created_at) VALUES ('_me', '_me', 'me', 'all', 'any', ?)").run(now());
    const ctx = writeCtx(f, f.humanId);
    writeEntry(ctx, { scope: "_me", kind: "preference", title: "Prefer short answers", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "convention", title: "Dates are ISO 8601", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "lesson", title: "Run the tests first", body: "x", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "skill", title: "sample-skill", body: "---\nname: sample-skill\ndescription: A sample skill\n---\nSteps", request_id: newId() } as never);
    writeEntry(ctx, { scope: "_me", kind: "journal", significance: "routine", title: "Shipped", body: "x", request_id: newId() } as never);
    printTree(f.db, "ctxd://_me", 2);
    expect(lines[0]).toBe("ctxd://_me/");
    const folders = lines.filter((l) => /^ {2}ctxd:\/\//.test(l)).map((l) => l.trim()).sort();
    expect(folders).toEqual([
      "ctxd://_me/conventions/  1 convention entries",
      "ctxd://_me/journal/  1 journal entries",
      "ctxd://_me/lessons/  1 lesson entries",
      "ctxd://_me/preferences/  1 preference entries",
      "ctxd://_me/skills/  1 skill entries",
    ]);
  });

  it("still prints a child folder's line even when contextGet can't resolve it yet (regression: journal/ silently vanishing)", () => {
    const f = setup();
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "journal", significance: "routine", title: "J", body: "x", request_id: newId() } as never);
    writeEntry(writeCtx(f, f.humanId), { scope: "notes", kind: "decision", title: "D", body: "x", request_id: newId() } as never);
    printTree(f.db, "ctxd://notes/", 2);
    expect(lines.some((l) => l.includes("ctxd://notes/journal/"))).toBe(true);
    expect(lines.some((l) => l.includes("ctxd://notes/decisions/"))).toBe(true);
  });
});
