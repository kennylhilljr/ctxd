import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { resolveFlags } from "../../src/config/flags.js";
import { openDatabase } from "../../src/store/db.js";
import { handleClaim } from "../../src/store/claim.js";
import { flagEntry } from "../../src/store/flag.js";
import { writeEntry } from "../../src/store/write.js";
import { dispatchWithDb } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER, type CtxdHookEvent } from "../../src/hooks/adapters.js";
import "../../src/hooks/handlers.js";

/**
 * HK-2 (read moment R2: resume and fork briefs list what changed since the session's last read)
 * and BS-20 (every hook-injected brief adds one tool_metrics row).
 */

const HEADING = "Changed since your last read:";

interface Fixture {
  db: Database.Database;
  dataDir: string;
  nodeId: string;
  clientId: string;
  otherClientId: string;
}

function setup(): Fixture {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-resume-changes-"));
  const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  const addScope = (name: string): string => {
    const scopeId = newId();
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, ?, ?)").run(scopeId, name, at);
    return scopeId;
  };
  const addClient = (name: string, vendor: string, scopeIds: string[]): string => {
    const clientId = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(clientId, name, vendor, nodeId, newId(), at);
    for (const scopeId of scopeIds) {
      db.prepare("INSERT INTO client_grants (client_id, scope_id, level, expires_at, granted_by) VALUES (?, ?, 'write', ?, 'human')").run(
        clientId,
        scopeId,
        new Date(Date.now() + 86_400_000).toISOString(),
      );
    }
    return clientId;
  };
  const notes = addScope("notes");
  const projectB = addScope("project-b");
  const clientId = addClient("claude-code", "anthropic", [notes]);
  const otherClientId = addClient("codex", "openai", [notes, projectB]);
  return { db, dataDir, nodeId, clientId, otherClientId };
}

/**
 * Lets the HLC's millisecond advance, so "before" and "after" a hook call are distinct. It watches the
 * clock instead of sleeping: a throttled macOS runner stretches short timers enough to time out the bulk tests.
 */
const tick = (): void => {
  const from = Date.now();
  while (Date.now() <= from);
};

/** A note written by the other client; returns its entry id. */
function write(f: Fixture, title: string, scope = "notes"): string {
  tick();
  const before = new Set((f.db.prepare("SELECT entry_id FROM entries").all() as { entry_id: string }[]).map((r) => r.entry_id));
  writeEntry(
    { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.otherClientId },
    { scope, kind: "note", title, body: `${title}.`, request_id: newId() } as never,
  );
  const rows = f.db.prepare("SELECT entry_id FROM entries").all() as { entry_id: string }[];
  tick();
  return rows.find((r) => !before.has(r.entry_id))!.entry_id;
}

async function hook(f: Fixture, event: CtxdHookEvent, input: Record<string, unknown>, opts: { scope?: string; flags?: Map<string, boolean> } = {}): Promise<string> {
  const result = await dispatchWithDb(
    f.db,
    event,
    CLAUDE_CODE_ADAPTER,
    "claude-code",
    opts.scope ?? "notes",
    f.dataDir,
    { session_id: "s1", cwd: f.dataDir, ...input },
    {},
    f.dataDir,
    undefined,
    opts.flags ?? resolveFlags(undefined),
    "",
    {},
  );
  return result?.text ?? "";
}

const start = (f: Fixture, source: string, extra: Record<string, unknown> = {}): Promise<string> => hook(f, "session-start", { source, ...extra });

function metrics(f: Fixture): { client_id: string; tool: string; scope_id: string | null; chars: number; est_tokens: number; truncated: number }[] {
  return f.db.prepare("SELECT client_id, tool, scope_id, chars, est_tokens, truncated FROM tool_metrics ORDER BY rowid").all() as ReturnType<typeof metrics>;
}

function changedSection(text: string): string {
  const at = text.indexOf(HEADING);
  return at < 0 ? "" : text.slice(at).split("\n\n")[0]!;
}

describe("HK-2: a resumed session sees what changed since its last read", () => {
  it("adds no changes section when nothing changed", async () => {
    const f = setup();
    write(f, "Old fact");
    await start(f, "startup");
    tick();
    expect(await start(f, "resume")).not.toContain(HEADING);
  });

  it("lists changed entries newest first as ref, kind, status and title", async () => {
    const f = setup();
    write(f, "Old fact");
    await start(f, "startup");
    const first = write(f, "First change");
    const second = write(f, "Second change");

    const lines = changedSection(await start(f, "resume")).split("\n");
    expect(lines).toEqual([HEADING, `- ctxd:notes/${second} | note | active | Second change`, `- ctxd:notes/${first} | note | active | First change`]);
  });

  it("counts from the last hook that saw the session, not from its start", async () => {
    const f = setup();
    await start(f, "startup");
    write(f, "Seen before stop");
    await hook(f, "stop", { stop_hook_active: true });
    write(f, "Written after stop");

    const section = changedSection(await start(f, "resume"));
    expect(section).toContain("Written after stop");
    expect(section).not.toContain("Seen before stop");
  });

  it("leaves the changes out of startup, compact and clear briefs", async () => {
    const f = setup();
    for (const source of ["startup", "compact", "clear"]) {
      await start(f, "startup");
      write(f, `Change before ${source}`);
      expect(await start(f, source)).not.toContain(HEADING);
    }
  });

  it("leaves out unreadable, purged, quarantined, unsafe and hidden proposed skill entries", async () => {
    const f = setup();
    await start(f, "startup");
    write(f, "Unreadable fact", "project-b");
    const purged = write(f, "Purged fact");
    const quarantined = write(f, "Quarantined fact");
    const unsafe = write(f, "Unsafe fact");
    const skill = write(f, "Hidden skill");
    write(f, "Visible fact");
    f.db.prepare("UPDATE entries SET purged_at = ? WHERE entry_id = ?").run(new Date().toISOString(), purged);
    f.db.prepare("UPDATE entries SET status = 'quarantined' WHERE entry_id = ?").run(quarantined);
    f.db.prepare("INSERT INTO flags (entry_id, flag_id, flagged_by, problem, reason, flagged_hlc) VALUES (?, ?, ?, 'unsafe', 'test', ?)").run(
      unsafe,
      newId(),
      f.otherClientId,
      new HlcClock(f.nodeId).tick(),
    );
    f.db.prepare("UPDATE entries SET kind = 'skill', status = 'proposed' WHERE entry_id = ?").run(skill);

    const section = changedSection(await start(f, "resume"));
    expect(section).toContain("Visible fact");
    for (const title of ["Unreadable fact", "Purged fact", "Quarantined fact", "Unsafe fact", "Hidden skill"]) expect(section).not.toContain(title);
  });

  it("leaves out a flagged entry, also after an edit closes its flags, until a human unflags it", async () => {
    const f = setup();
    const flagged = write(f, "Flagged note");
    const edited = write(f, "Edited note");
    await start(f, "startup");
    tick();
    const ctx = { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.otherClientId };
    for (const id of [flagged, edited]) flagEntry(ctx, { ref: `ctxd:notes/${id}`, problem: "wrong", reason: "Out of date" } as never);
    const { content_rev } = f.db.prepare("SELECT content_rev FROM entries WHERE entry_id = ?").get(edited) as { content_rev: string };
    writeEntry(ctx, { scope: "notes", kind: "note", id: edited, title: "Edited note again", body: "Edited.", expected_rev: content_rev, request_id: newId() } as never);
    expect(f.db.prepare("SELECT status, title FROM entries WHERE entry_id = ?").get(edited)).toEqual({ status: "flagged", title: "Edited note again" });
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM flags WHERE entry_id = ? AND resolved IS NULL").get(edited)).toEqual({ n: 0 });

    expect(await start(f, "resume")).not.toContain(HEADING);
  });

  it("does not let hidden entries crowd out a readable one", async () => {
    const f = setup();
    await start(f, "startup");
    const visible = write(f, "Readable note");
    for (let i = 0; i < 20; i++) write(f, `Hidden skill ${i}`);
    f.db.prepare("UPDATE entries SET kind = 'skill', status = 'proposed' WHERE entry_id != ?").run(visible);

    expect(changedSection(await start(f, "resume")).split("\n")).toEqual([HEADING, `- ctxd:notes/${visible} | note | active | Readable note`]);
    expect(metrics(f).at(-1)!.truncated).toBe(0);
  });

  it("loads only the entries it can show, and never their bodies", async () => {
    const f = setup();
    await start(f, "startup");
    for (let i = 0; i < 25; i++) write(f, `Change number ${i}`);

    let titlesRead = 0;
    const changeQueries: string[] = [];
    const prepare = f.db.prepare.bind(f.db);
    const spy = vi.spyOn(f.db, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("updated_hlc > ?")) changeQueries.push(sql);
      if (sql.includes("WHERE e.rowid = ?")) {
        changeQueries.push(sql);
        const get = statement.get.bind(statement);
        statement.get = ((...args: unknown[]) => (titlesRead++, get(...args))) as typeof statement.get;
      }
      return statement;
    }) as typeof f.db.prepare);
    const section = changedSection(await start(f, "resume"));
    spy.mockRestore();

    expect(section).toContain("Change number 24");
    expect(changeQueries).toHaveLength(2);
    for (const sql of changeQueries) expect(sql).not.toMatch(/\bbody\b/);
    expect(titlesRead).toBeGreaterThan(0);
    expect(titlesRead).toBeLessThan(20);
  });

  it("gives the normal brief when the session row is missing", async () => {
    const f = setup();
    write(f, "Some fact");
    const text = await start(f, "resume");
    expect(text).not.toContain(HEADING);
    expect(text).not.toContain("unavailable");
  });

  it("uses the parent session for a fork only when the hook input names it", async () => {
    const f = setup();
    await start(f, "startup");
    write(f, "Change after parent read");

    const unnamed = await start(f, "fork", { session_id: "fork-1" });
    expect(unnamed).not.toContain(HEADING);
    const unsafeName = await start(f, "fork", { session_id: "fork-2", parent_session_id: "../s1" });
    expect(unsafeName).not.toContain(HEADING);
    const named = await start(f, "fork", { session_id: "fork-3", parent_session_id: "s1" });
    expect(changedSection(named)).toContain("Change after parent read");
  });

  it("keeps the newest lines within the budget and records the brief as cut", async () => {
    const f = setup();
    await start(f, "startup");
    for (let i = 0; i < 20; i++) write(f, `Change number ${i}`);

    const text = await start(f, "resume");
    const section = changedSection(text);
    expect(section.length).toBeLessThanOrEqual(1000);
    expect(section).toContain("Change number 19");
    expect(section).not.toContain("Change number 0\n");
    expect(section).toContain("(more:");
    expect(text.length).toBeLessThanOrEqual(9500);
    expect(metrics(f).at(-1)!.truncated).toBe(1);
  });
});

describe("BS-20: hook-injected briefs are metered", () => {
  it("records one row per injected brief with its size", async () => {
    const f = setup();
    write(f, "Some fact");
    f.db.prepare("UPDATE entries SET kind = 'status'").run();
    const text = await start(f, "startup");
    const scopeId = (f.db.prepare("SELECT scope_id FROM scopes WHERE name = 'notes'").get() as { scope_id: string }).scope_id;
    expect(metrics(f)).toEqual([
      { client_id: f.clientId, tool: "hook:session-start", scope_id: scopeId, chars: text.length, est_tokens: Math.ceil(text.length / 4), truncated: 0 },
    ]);
  });

  it("meters the subagent brief", async () => {
    const f = setup();
    write(f, "Some fact");
    f.db.prepare("UPDATE entries SET kind = 'status'").run();
    const text = await hook(f, "subagent-start", {});
    expect(text).not.toBe("");
    expect(metrics(f)).toMatchObject([{ tool: "hook:subagent-start", chars: text.length, truncated: 0 }]);
  });

  it("records a brief as cut when only a section inside it was cut", async () => {
    const f = setup();
    writeEntry(
      { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.otherClientId },
      { scope: "notes", kind: "handoff", title: "Long handoff", body: "word ".repeat(400), request_id: newId() } as never,
    );
    const subagent = await hook(f, "subagent-start", {});
    const resume = await start(f, "resume");
    for (const text of [subagent, resume]) {
      expect(text).toContain("(more: ctxd://notes/handoffs/)");
      expect(text.length).toBeLessThan(3000);
    }
    expect(metrics(f).map((m) => m.truncated)).toEqual([1, 1]);
  });

  it("records a brief as cut when a changed title is shortened", async () => {
    const f = setup();
    await start(f, "startup");
    write(f, "Long title ".repeat(10).trim());
    expect(changedSection(await start(f, "resume"))).toContain("…");
    expect(metrics(f).at(-1)!.truncated).toBe(1);
  });

  /** An active claim held by the other client; its title and paths are what the brief shortens. */
  function claim(f: Fixture, title: string, paths?: string[]): void {
    tick();
    const ctx = { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.otherClientId };
    handleClaim(ctx, { scope: "notes", action: "claim", title, paths, ttl_minutes: 120 } as never);
  }

  it("records a brief as cut when a claim's title is clipped but its line and section fit", async () => {
    const f = setup();
    claim(f, "Rewrite the importer for the new format!");
    const text = await hook(f, "subagent-start", {});
    expect(text).toContain("- claimed by codex: Rewrite the importe… (<1d, writes: unknown)");
    expect(text).not.toContain("(more:");
    expect(metrics(f).map((m) => m.truncated)).toEqual([1]);
  });

  it.each([
    ["a path is clipped", ["src/importer/format/*.ts"], "writes: src/importer/format…"],
    ["paths past the third are left out", ["a.md", "b.md", "c.md", "d.md"], "writes: a.md, b.md, c.md, ...)"],
  ])("records a brief as cut when %s in a claim's write intent", async (_name, paths, shown) => {
    const f = setup();
    claim(f, "Importer", paths);
    expect(await hook(f, "subagent-start", {})).toContain(shown);
    expect(metrics(f).map((m) => m.truncated)).toEqual([1]);
  });

  it("does not record a cut for text the injected brief never shows", async () => {
    const f = setup();
    // A micro claim line shows only how many overlaps there are, never the other claims' clipped titles.
    claim(f, "Importer rewrite", ["src/a.ts"]);
    claim(f, "Exporter rewrite", ["src/a.ts"]);
    const text = await hook(f, "subagent-start", {});
    expect(text).toContain("Importer rewrite (<1d, writes: src/a.ts; overlaps 1)");
    expect(metrics(f).map((m) => m.truncated)).toEqual([0]);
  });

  it("counts overlap notices left out as a cut only where notices are injected", async () => {
    const f = setup();
    // Four claims on one path overlap in six pairs: a notice for three, then a count. The claim lines fit whole.
    for (const title of ["A", "B", "C", "D"]) claim(f, title, ["a.md"]);
    expect(await start(f, "startup")).toContain("3 more overlapping pairs not shown");
    expect(await hook(f, "subagent-start", {})).not.toContain("not shown");
    expect(metrics(f).map((m) => [m.tool, m.truncated])).toEqual([
      ["hook:session-start", 1],
      ["hook:subagent-start", 0],
    ]);
  });

  it("records a brief as cut when open signals past the fifth are only counted", async () => {
    const f = setup();
    const ctx = { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId: f.otherClientId };
    for (let i = 0; i < 6; i++) flagEntry(ctx, { ref: `ctxd:notes/${write(f, `Note ${i}`)}`, problem: "wrong", reason: "Old" } as never);
    expect(await hook(f, "subagent-start", {})).toContain("(+1 more)");
    expect(metrics(f).map((m) => m.truncated)).toEqual([1]);
  });

  it("records a brief as cut when a skill's description is shortened in the catalog", async () => {
    const f = setup();
    const id = write(f, "import-helper");
    const body = `---\nname: import-helper\ndescription: ${"Imports files. ".repeat(10).trim()}\n---\nSteps.\n`;
    f.db.prepare("UPDATE entries SET kind = 'skill', body = ? WHERE entry_id = ?").run(body, id);
    expect(await start(f, "startup")).toContain("- import-helper: Imports files.");
    expect(metrics(f).map((m) => m.truncated)).toEqual([1]);
  });

  function addPeer(f: Fixture, name: string): void {
    const at = new Date().toISOString();
    f.db.prepare(
      "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, last_synced_at) VALUES (?, ?, 'https://peer.example', 'home', ?, 'keychain:ref', ?, ?)",
    ).run(newId(), name, newId(), at, at);
  }

  it.each([
    ["is whole", ["hub"], 0],
    ["shortens a long peer name", [`sample-node-${"x".repeat(40)}`], 1],
    ["only counts the peers past the fifth", ["p1", "p2", "p3", "p4", "p5", "p6"], 1],
  ])("records whether the brief is cut when its peer sync line %s", async (_name, peers, truncated) => {
    const f = setup();
    for (const name of peers) addPeer(f, name);
    const flags = new Map([...resolveFlags(undefined), ["sync", true]] as [string, boolean][]);
    for (const event of ["session-start", "subagent-start"] as const) {
      expect(await hook(f, event, { source: "startup" }, { flags })).toContain("Last successful sync:");
    }
    expect(metrics(f).map((m) => m.truncated)).toEqual([truncated, truncated]);
  });

  it("leaves the peer sync line out, and records no cut for it, when the sync flag is off", async () => {
    const f = setup();
    for (const name of ["p1", "p2", "p3", "p4", "p5", "p6"]) addPeer(f, name);
    write(f, "Some fact");
    f.db.prepare("UPDATE entries SET kind = 'status'").run();
    const flags = new Map([...resolveFlags(undefined), ["sync", false]] as [string, boolean][]);
    for (const event of ["session-start", "subagent-start"] as const) {
      const text = await hook(f, event, { source: "startup" }, { flags });
      expect(text).toContain("Some fact");
      expect(text).not.toContain("Last successful sync:");
    }
    expect(metrics(f).map((m) => m.truncated)).toEqual([0, 0]);
  });

  it("records nothing when no brief is injected or metering is off", async () => {
    const f = setup();
    await hook(f, "session-start", { source: "startup" }, { scope: "no-such-scope" });
    await hook(f, "session-start", { source: "startup" }, { flags: new Map([...resolveFlags(undefined), ["metering", false]]) });
    expect(metrics(f)).toEqual([]);
  });

  it("still returns the brief when recording the row fails", async () => {
    const f = setup();
    write(f, "Some fact");
    f.db.prepare("UPDATE entries SET kind = 'status'").run();
    f.db.exec("DROP TABLE tool_metrics");
    for (const event of ["session-start", "subagent-start"] as const) {
      const text = await hook(f, event, { source: "startup" });
      expect(text).toContain("Some fact");
      expect(text).not.toContain("unavailable");
    }
  });
});
