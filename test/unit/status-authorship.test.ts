import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { setEntryStatus } from "../../src/store/tidy.js";
import { flagEntry, unflagEntry } from "../../src/store/flag.js";
import { resolveEntry } from "../../src/store/review.js";
import { openQuarantine } from "../../src/store/hygiene.js";
import { isHumanAuthored, withAuthor } from "../../src/store/event-author.js";
import { applyEvent, toWireEvent, type EventRow } from "../../src/sync/apply.js";
import { pinPublicKey } from "../../src/security/event-signatures.js";

/**
 * Spec 7.4 (#198): every locally written event that can hold status_rev records the author class
 * of the authenticated local client, so every node applies "a human event wins" the same way.
 * Fixture names are invented (AGENTS.md).
 */

function fixture(scopeId = newId()) {
  const db = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  const agentId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'agent-a', 'openai', ?, ?, ?)").run(agentId, nodeId, newId(), at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(scopeId, at);
  db.prepare("INSERT INTO pools (pool_id, name, created_at) VALUES ('pool-dev', 'pool-dev', ?)").run(at);
  db.prepare("INSERT INTO pool_members (pool_id, principal) VALUES ('pool-dev', ?)").run(`client:${agentId}`);
  db.prepare("INSERT INTO pool_grants (pool_id, scope_id, level) VALUES ('pool-dev', ?, 'write')").run(scopeId);
  return { db, nodeId, humanId, agentId, scopeId };
}

type Fixture = ReturnType<typeof fixture>;

function ctx(f: Fixture, clientId: string, signed = false): WriteContext {
  return { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId, flags: new Map([["signed_events", signed]]) };
}

function write(f: Fixture, clientId: string, signed = false): { id: string; ref: string } {
  return writeEntry(ctx(f, clientId, signed), { scope: "sample-app", kind: "task", title: "Ship the beta", body: "b", request_id: newId() } as never) as { id: string; ref: string };
}

function authors(f: Fixture): { op: string; author: string | null }[] {
  return f.db.prepare("SELECT op, json_extract(payload, '$.author') AS author FROM events ORDER BY origin_seq").all() as never;
}

// RP-AC-5: nodes converge on status only if every writer records the same author class (#198).
describe("status authorship (Spec 7.4, #198)", () => {
  it("stamps the create event and every status writer with the local client's class", () => {
    const f = fixture();
    const entry = write(f, f.humanId);
    setEntryStatus(ctx(f, f.agentId), entry.ref, "archived");
    setEntryStatus(ctx(f, f.humanId), entry.ref, "active");
    flagEntry(ctx(f, f.agentId), { ref: entry.ref, problem: "stale", reason: "outdated" });
    unflagEntry(ctx(f, f.humanId), entry.ref);
    expect(authors(f)).toEqual([
      { op: "create", author: "human" },
      { op: "status", author: "agent" },
      { op: "status", author: "human" },
      { op: "flag", author: "agent" },
      { op: "unflag", author: "human" },
    ]);
  });

  it("stamps a review resolve, which used to store an empty payload", () => {
    const f = fixture();
    const entry = write(f, f.humanId);
    f.db.prepare("UPDATE entries SET status = 'proposed' WHERE entry_id = ?").run(entry.id);
    resolveEntry(ctx(f, f.humanId), entry.ref);
    expect(authors(f).at(-1)).toEqual({ op: "resolve", author: "human" });
  });

  it("stamps a human's quarantine of an agent's entries", () => {
    const f = fixture();
    write(f, f.agentId);
    openQuarantine(ctx(f, f.humanId), { client: "agent-a" });
    expect(authors(f).filter((a) => a.op === "quarantine")).toEqual([{ op: "quarantine", author: "human" }]);
  });

  it("leaves events that cannot hold status_rev unchanged", () => {
    const f = fixture();
    const entry = write(f, f.agentId);
    writeEntry(ctx(f, f.agentId), { scope: "sample-app", kind: "note", title: "Linked", body: "b", request_id: newId(), links: [{ type: "relates_to", ref: entry.ref }] } as never);
    const relate = f.db.prepare("SELECT payload FROM events WHERE op = 'relate'").get() as { payload: string };
    expect(JSON.parse(relate.payload)).not.toHaveProperty("author");
    expect(authors(f)[0]).toEqual({ op: "create", author: "agent" });
  });

  it("derives the class only from the local client: a caller-supplied author is overwritten, an unknown client is an agent", () => {
    const f = fixture();
    expect(withAuthor(f.db, f.agentId, "status", "status", { status: "archived", author: "human" })).toEqual({ status: "archived", author: "agent" });
    expect(withAuthor(f.db, newId(), "status", "status", { status: "archived" })).toEqual({ status: "archived", author: "agent" });
    expect(withAuthor(f.db, f.humanId, "relate", "relations", { type: "relates" })).toEqual({ type: "relates" });
  });

  it("counts only an explicit author: 'human' as human", () => {
    expect(isHumanAuthored({ status: "archived", author: "human" })).toBe(true);
    for (const payload of [{ status: "archived" }, { author: "agent" }, { author: null }, { author: "Human" }, null, "human"]) expect(isHumanAuthored(payload)).toBe(false);
  });

  it("RP-AC-5: the event signature covers author: a peer rejects an event whose author was changed in transit", () => {
    const source = fixture();
    const entry = write(source, source.agentId, true);
    setEntryStatus(ctx(source, source.agentId, true), entry.ref, "archived");
    const wires = (source.db.prepare("SELECT * FROM events ORDER BY origin_seq").all() as EventRow[]).map(toWireEvent);
    const [create, status] = wires as [ReturnType<typeof toWireEvent>, ReturnType<typeof toWireEvent>];
    expect(status.payload).toMatchObject({ author: "agent" });

    const target = fixture(source.scopeId);
    if (!create.publicKey) throw new Error("expected a signed event");
    pinPublicKey(target.db, create.originNode, create.publicKey, create.originSeq);
    applyEvent(target.db, create);
    expect(() => applyEvent(target.db, { ...status, payload: { ...status.payload, author: "human" } })).toThrow(/Payload hash mismatch/);
    expect(applyEvent(target.db, status).outcome).toBe("fast-forward");
  });
});
