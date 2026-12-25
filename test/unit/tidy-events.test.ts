import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run, type TidyPrompt } from "../../src/cli/tidy.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { flagEntry } from "../../src/store/flag.js";
import { openDatabase } from "../../src/store/db.js";
import { purgeEntry } from "../../src/store/purge.js";
import { rebuild } from "../../src/store/rebuild.js";
import { applyTidyFinding, findTidyCandidates, setEntryStatus, setReviewAfter, type TidyFinding } from "../../src/store/tidy.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { applyEvent } from "../../src/sync/apply.js";
import { servePull } from "../../src/sync/pull.js";

/** CH-10, CH-11, KM-12: review-by dates and `ctxd tidy` confirmations (SPEC 7.6.7). Fixture names are invented. */

interface Node {
  dir: string;
  db: Database.Database;
  clock: HlcClock;
  nodeId: string;
  humanId: string;
  agentId: string;
}

function makeNode(notesId: string): Node {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-tidy-events-"));
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(notesId, at);
  const humanId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
  const agentId = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), at);
  return { dir, db, clock: new HlcClock(nodeId), nodeId, humanId, agentId };
}

function ctx(n: Node, clientId = n.humanId): WriteContext {
  return { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId };
}

function pull(from: Node, to: Node): void {
  const vector: Record<string, number> = {};
  let more = true;
  while (more) {
    const res = servePull(from.db, "home", { node: to.nodeId, vector, limit: 500 });
    for (const event of res.events) applyEvent(to.db, event);
    Object.assign(vector, res.through);
    more = res.more;
  }
}

/** A `status` entry (14-day default) whose review date passed, set by the ordinary review-date event. */
function dueEntry(n: Node, title = "Sample-app rollout"): { id: string; ref: string } {
  const created = writeEntry(ctx(n), { scope: "notes", kind: "status", title, body: "b", request_id: newId() } as never) as { id: string; ref: string };
  setReviewAfter(ctx(n), created.id, "2000-01-01");
  return created;
}

function row(n: Node, id: string): { status: string; review_after: string | null; status_rev: string } {
  return n.db.prepare("SELECT status, review_after, status_rev FROM entries WHERE entry_id = ?").get(id) as never;
}

function eventCount(n: Node): number {
  return (n.db.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c;
}

function reviewFinding(n: Node, ref: string): TidyFinding {
  return findTidyCandidates(n.db).find((f) => f.kind === "review-due" && f.ref === ref)!;
}

const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

afterEach(() => vi.restoreAllMocks());

describe("CH-10, KM-12: a snoozed review date is a status event (SPEC 7.6.7)", () => {
  it("CH-10, KM-12: appends one status event carrying only review_after, and survives a rebuild", () => {
    const n = makeNode(newId());
    const { id, ref } = dueEntry(n);
    const before = eventCount(n);
    applyTidyFinding(ctx(n), reviewFinding(n, ref));

    expect(eventCount(n)).toBe(before + 1);
    const event = n.db.prepare("SELECT op, part, payload, prev FROM events WHERE entry_id = ? ORDER BY origin_seq DESC LIMIT 1").get(id) as Record<string, string>;
    expect(event).toMatchObject({ op: "status", part: "status" });
    expect(JSON.parse(event.payload!)).toEqual({ author: "human", review_after: inDays(14) });
    expect(JSON.parse(event.prev!)).toEqual({ review_after: "2000-01-01" });
    const snoozed = row(n, id);
    expect(snoozed).toMatchObject({ status: "active", review_after: inDays(14) });

    rebuild(n.db);
    expect(row(n, id)).toEqual(snoozed);
  });

  it("CH-10, KM-12: the new date reaches a second node", () => {
    const notesId = newId();
    const a = makeNode(notesId);
    const b = makeNode(notesId);
    const { id, ref } = dueEntry(a);
    pull(a, b);
    applyTidyFinding(ctx(a), reviewFinding(a, ref));
    pull(a, b);
    expect(row(b, id)).toEqual(row(a, id));
    expect(row(b, id).review_after).toBe(inDays(14));
  });

  it("CH-10, KM-12: concurrent status and date changes converge on both nodes and after rebuild", async () => {
    await fc.assert(
      fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.constantFrom("archived", "superseded", "active"), (humanStatus, snoozeFirst, syncAFirst, status) => {
        const notesId = newId();
        const a = makeNode(notesId);
        const b = makeNode(notesId);
        const { id, ref } = dueEntry(a);
        pull(a, b);
        const snooze = () => void applyTidyFinding(ctx(a), reviewFinding(a, ref));
        const change = () => setEntryStatus(ctx(b, humanStatus ? b.humanId : b.agentId), ref, status);
        const [first, second] = snoozeFirst ? [snooze, change] : [change, snooze];
        first();
        const start = Date.now();
        while (Date.now() === start);
        second();
        const order: [Node, Node][] = syncAFirst ? [[a, b], [b, a]] : [[b, a], [a, b]];
        for (const [from, to] of order) pull(from, to);

        expect(row(b, id)).toEqual(row(a, id));
        // The snooze is by a human, so it loses only to a later human change (Spec 7.4).
        const snoozeWins = !humanStatus || !snoozeFirst;
        expect(row(a, id)).toMatchObject(snoozeWins ? { status: "active", review_after: inDays(14) } : { status, review_after: "2000-01-01" });
        const merged = row(a, id);
        rebuild(a.db);
        rebuild(b.db);
        expect(row(a, id)).toEqual(merged);
        expect(row(b, id)).toEqual(merged);
      }),
      { numRuns: 25 },
    );
  }, 60_000);

  it("CH-11: a purged entry is not changed", () => {
    const n = makeNode(newId());
    const { id, ref } = dueEntry(n);
    const finding = reviewFinding(n, ref);
    purgeEntry(ctx(n), ref, "sample reason");
    const before = eventCount(n);
    const purged = row(n, id);
    expect(() => applyTidyFinding(ctx(n), finding)).toThrow(/not found/i);
    expect(eventCount(n)).toBe(before);
    expect(row(n, id)).toEqual(purged);
  });

  it("CH-10, CH-11: a purge from another connection cannot land between the check and the event", () => {
    const n = makeNode(newId());
    const { id, ref } = dueEntry(n);
    const other = openDatabase(join(n.dir, "ctxd.db"));
    other.pragma("busy_timeout = 0");
    let attempted = false;
    let refused: unknown;
    // The clock is read while the event is being built, after the entry has been checked.
    class PurgingClock extends HlcClock {
      override wallTime(): number {
        if (!attempted) {
          attempted = true;
          try {
            purgeEntry({ ...ctx(n), db: other, clock: new HlcClock(n.nodeId) }, ref, "sample reason");
          } catch (err) {
            refused = err;
          }
        }
        return super.wallTime();
      }
    }
    setReviewAfter({ ...ctx(n), clock: new PurgingClock(n.nodeId) }, id, "2030-01-01");
    other.close();

    expect(refused).toMatchObject({ code: "SQLITE_BUSY" });
    expect(row(n, id).review_after).toBe("2030-01-01");
  });
});

/** Answers in order; records what was asked. */
function prompt(interactive: boolean, answers: string[]): TidyPrompt & { asked: string[] } {
  const asked: string[] = [];
  return {
    interactive,
    asked,
    async ask(question) {
      asked.push(question);
      return answers.shift() ?? "";
    },
  };
}

function output(): () => string {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void lines.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => void lines.push(a.join(" ")));
  return () => lines.join("\n");
}

describe("CH-11: ctxd tidy asks before each change", () => {
  function threeDue(): { n: Node; ids: string[]; argv: string[] } {
    const n = makeNode(newId());
    // Distinct titles, so no duplicate finding joins the three review findings.
    const ids = ["Alpha rollout", "Billing cleanup", "Search tuning"].map((title) => dueEntry(n, title).id);
    return { n, ids, argv: ["--data-dir", n.dir] };
  }

  const snoozedCount = (n: Node, ids: string[]) => ids.filter((id) => row(n, id).review_after !== "2000-01-01").length;

  it("CH-11: accept applies that finding; an empty or unknown answer skips", async () => {
    const { n, ids, argv } = threeDue();
    const out = output();
    const p = prompt(true, ["a", "", "what"]);
    expect(await run(argv, p)).toBe(0);
    expect(p.asked).toHaveLength(3);
    expect(p.asked[0]).toContain("[a]ccept, [s]kip, [q]uit");
    expect(snoozedCount(n, ids)).toBe(1);
    expect(out()).toContain("review-due");
    expect(out()).toContain("review snoozed 14 more days");
  });

  it("CH-11: quit stops asking and leaves the rest unchanged", async () => {
    const { n, ids, argv } = threeDue();
    output();
    const p = prompt(true, ["skip", "q", "a"]);
    expect(await run(argv, p)).toBe(0);
    expect(p.asked).toHaveLength(2);
    expect(snoozedCount(n, ids)).toBe(0);
  });

  it("CH-11: a finding that can no longer be applied is reported and the next is still asked", async () => {
    const n = makeNode(newId());
    for (const body of ["x", "y"]) writeEntry(ctx(n), { scope: "notes", kind: "fact", title: "Sample-app uses Postgres", body, request_id: newId() } as never);
    const { id } = dueEntry(n, "Billing cleanup");
    const out = output();
    const p = prompt(true, ["a", "a"]);
    expect(await run(["--data-dir", n.dir], p)).toBe(1);
    expect(p.asked).toHaveLength(2);
    // The review finding is listed first and applies; the duplicate is refused.
    expect(row(n, id).review_after).toBe(inDays(14));
    expect(out()).toContain("never auto-applied");
  });

  it("CH-11: no terminal means no prompt, only the numbered list, and nothing changes", async () => {
    const { n, ids, argv } = threeDue();
    const out = output();
    const p = prompt(false, ["a", "a", "a"]);
    const before = eventCount(n);
    expect(await run(argv, p)).toBe(0);
    expect(p.asked).toHaveLength(0);
    expect(eventCount(n)).toBe(before);
    expect(snoozedCount(n, ids)).toBe(0);
    expect(out()).toContain("[0] review-due");
    expect(out()).toContain("Apply one with: ctxd tidy --apply <n>");
  });

  it("CH-11: --apply <n> applies one finding without asking, with or without a terminal", async () => {
    for (const interactive of [true, false]) {
      const { n, ids, argv } = threeDue();
      output();
      const p = prompt(interactive, []);
      expect(await run([...argv, "--apply", "0"], p)).toBe(0);
      expect(p.asked).toHaveLength(0);
      expect(snoozedCount(n, ids)).toBe(1);
    }
  });

  /** Answers "a" to the first question, after `change` has run through a second connection. */
  async function acceptAfter(n: Node, change: (other: WriteContext) => void): Promise<number> {
    const other = openDatabase(join(n.dir, "ctxd.db"));
    let asked = 0;
    const p: TidyPrompt = {
      interactive: true,
      async ask() {
        if (asked++ > 0) return "q";
        change({ ...ctx(n), db: other, clock: new HlcClock(n.nodeId) });
        return "a";
      },
    };
    const code = await run(["--data-dir", n.dir], p);
    other.close();
    return code;
  }

  it.each(["2099-01-01", "2001-01-01"])("CH-11: a review date set to %s while the question is open is kept", async (date) => {
    const n = makeNode(newId());
    const { id } = dueEntry(n);
    const out = output();
    expect(await acceptAfter(n, (other) => setReviewAfter(other, id, date))).toBe(0);
    expect(row(n, id).review_after).toBe(date);
    expect(out()).toContain("changed while you were deciding");
  });

  it("CH-11: a stale entry updated while the question is open is not archived", async () => {
    const n = makeNode(newId());
    const created = writeEntry(ctx(n), { scope: "notes", kind: "note", title: "Sample-app note", body: "b", request_id: newId() } as never) as { id: string };
    // Read-side ageing only: the entry's events stay as written.
    const later = Date.now() + 500 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    const out = output();
    await acceptAfter(n, (other) => {
      clock.mockRestore();
      setEntryStatus(other, created.id, "active");
    });
    expect(out()).toContain("archive-stale");
    expect(out()).toContain("changed while you were deciding");
    expect(row(n, created.id).status).toBe("active");
  });

  it("CH-11: a flag added while the question is open is not closed with the old one", async () => {
    const n = makeNode(newId());
    const created = writeEntry(ctx(n), { scope: "notes", kind: "note", title: "Sample-app note", body: "b", request_id: newId() } as never) as { id: string; ref: string };
    flagEntry(ctx(n), { ref: created.ref, problem: "stale", reason: "sample reason" } as never);
    const later = Date.now() + 8 * 86_400_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const out = output();
    await acceptAfter(n, (other) => void flagEntry(other, { ref: created.ref, problem: "unsafe", reason: "sample reason" } as never));
    expect(out()).toContain("changed while you were deciding");
    expect(row(n, created.id).status).toBe("flagged");
  });

  it("CH-11: a date changed while the finding is being read is not paired with the older reason", async () => {
    const n = makeNode(newId());
    const { id } = dueEntry(n);
    const out = output();
    const other = openDatabase(join(n.dir, "ctxd.db"));
    const proto = Object.getPrototypeOf(n.db) as Database.Database;
    const prepare = proto.prepare;
    let changed = false;
    vi.spyOn(proto, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      // The revision query runs after the finder has read the entry, before the question is shown.
      if (!changed && sql.startsWith("SELECT content_rev, status_rev")) {
        changed = true;
        setReviewAfter({ ...ctx(n), db: other, clock: new HlcClock(n.nodeId) }, id, "2001-01-01");
      }
      return prepare.call(this, sql);
    });
    expect(await run(["--data-dir", n.dir], prompt(true, ["a"]))).toBe(0);
    other.close();

    expect(changed).toBe(true);
    expect(out()).toContain("review-by date 2000-01-01");
    expect(out()).toContain("changed while you were deciding");
    expect(row(n, id).review_after).toBe("2001-01-01");
  });

  it("CH-11: asking about each finding does not rescan every entry", async () => {
    const { n, argv } = threeDue();
    output();
    const prepare = vi.spyOn(Object.getPrototypeOf(n.db) as Database.Database, "prepare");
    const p = prompt(true, []);
    await run(argv, p);
    expect(p.asked).toHaveLength(3);
    const scans = prepare.mock.calls.filter(([sql]) => sql.includes("e.status = 'active'") && !sql.includes("e.entry_id IN"));
    // The first listing only: one scan for stale entries, one for duplicates.
    expect(scans).toHaveLength(2);
  });
});
