import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { estimateTokens } from "../../src/core/tokens.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import type { RequestContext } from "../../src/server/context.js";
import { contextGet } from "../../src/tools/get.js";

/** BS-5: context_get never exceeds max_tokens, and says what it left out (contract 8.2). */

type Out = { entries: Record<string, any>[]; folders?: Record<string, any>[]; truncated: boolean; hint?: string };

const CUT = "\n… [cut]";

function setup() {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-get-budget-")), "ctxd.db"), { create: true });
  const at = new Date().toISOString();
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), at);
  const human = newId();
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(human, nodeId, newId(), at);
  const clock = new HlcClock(nodeId);
  const write = (input: Record<string, unknown>): { id: string; ref: string } =>
    writeEntry({ db, clock, nodeId, clientId: human }, { scope: "notes", kind: "fact", body: "Body.", request_id: newId(), ...input } as never) as never;
  const ctx: RequestContext = { db, clock, nodeId, clientId: human, clientName: "human", vendor: "human", assumedPools: [] };
  const get = (ids: string[], max_tokens: number, related = false): Out => contextGet(ctx, { ids, related, max_tokens }) as Out;
  /** Sets a body directly, so a test can use any size or shape. */
  const setBody = (id: string, body: string): void => void db.prepare("UPDATE entries SET body = ? WHERE entry_id = ?").run(body, id);
  return { db, write, get, setBody };
}

const size = (out: Out): number => estimateTokens(JSON.stringify(out));

describe("BS-5: context_get fits max_tokens", () => {
  it("BS-5: cuts one oversized body at a paragraph break, marks it, and keeps its ref and provenance line", () => {
    const f = setup();
    const a = f.write({ title: "Large" });
    const paragraph = `${"word ".repeat(60).trim()}.`;
    const body = Array.from({ length: 40 }, () => paragraph).join("\n\n");
    f.setBody(a.id, body);
    const out = f.get([a.ref], 500);
    expect(size(out)).toBeLessThanOrEqual(500);
    expect(out.truncated).toBe(true);
    expect(out.hint).toContain("[cut]");
    const [entry] = out.entries;
    expect(entry!.ref).toBe(a.ref);
    expect(entry!.provenance).toContain(a.ref);
    expect(entry!.body.endsWith(CUT)).toBe(true);
    const head = entry!.body.slice(0, -CUT.length);
    expect(head.length).toBeGreaterThan(paragraph.length);
    expect(body.startsWith(`${head}\n\n`)).toBe(true);
  });

  it("BS-5: cuts the long body and leaves a short one whole", () => {
    const f = setup();
    const long = f.write({ title: "Long" });
    const short = f.write({ title: "Short", body: "Short body." });
    f.setBody(long.id, "word ".repeat(3000));
    const out = f.get([long.ref, short.ref], 1000);
    expect(size(out)).toBeLessThanOrEqual(1000);
    expect(out.entries.map((e) => e.ref)).toEqual([long.ref, short.ref]);
    expect(out.entries[0]!.body.endsWith(CUT)).toBe(true);
    expect(out.entries[1]!.body).toBe("Short body.");
  });

  it("BS-5: names the entries it left out", () => {
    const f = setup();
    const refs = Array.from({ length: 8 }, (_, i) => f.write({ title: `Note ${i}`, body: "word ".repeat(400) }).ref);
    const out = f.get(refs, 600);
    expect(size(out)).toBeLessThanOrEqual(600);
    const kept = out.entries.map((e) => e.ref);
    expect(kept).toEqual(refs.slice(0, kept.length));
    expect(kept.length).toBeLessThan(refs.length);
    expect(out.hint).toContain(`Left out: ${refs[kept.length]}`);
  });

  it("BS-5: trims a long folder listing and names refs from it", () => {
    const f = setup();
    const refs = Array.from({ length: 60 }, (_, i) => f.write({ title: `Fact ${i}`, summary: `Summary ${i}` }).ref);
    const out = f.get(["ctxd://notes/facts/"], 500);
    expect(size(out)).toBeLessThanOrEqual(500);
    expect(out.truncated).toBe(true);
    const listed = out.folders![0]!.children.map((c: { ref: string }) => c.ref);
    expect(listed.length).toBeGreaterThan(0);
    const named = out.hint!.match(/ctxd:notes\/\w+/g)!;
    expect(named.length).toBeGreaterThan(0);
    for (const ref of named) {
      expect(refs).toContain(ref);
      expect(listed).not.toContain(ref);
    }
    expect(out.hint).toMatch(/and \d+ more/);
  });

  it("BS-5: fits an entry whose links, tags and title alone exceed the budget", () => {
    const f = setup();
    const a = f.write({ title: "T".repeat(200), summary: "S".repeat(200), tags: Array.from({ length: 10 }, (_, i) => `tag-${i}-${"x".repeat(20)}`) });
    for (let i = 0; i < 40; i++) {
      f.db.prepare("INSERT INTO relations (link_id, entry_id, type, target, note, added_event) VALUES (?, ?, 'points_to', ?, ?, ?)").run(newId(), a.id, `file:src/file-${i}.ts`, "n".repeat(100), newId());
    }
    f.setBody(a.id, "word ".repeat(2000));
    const out = f.get([a.ref], 500);
    expect(size(out)).toBeLessThanOrEqual(500);
    expect(out.truncated).toBe(true);
    expect(out.entries[0]).toMatchObject({ ref: a.ref, provenance: expect.stringContaining(a.ref) });
    expect(out.entries[0]!.body.endsWith(CUT)).toBe(true);
    // The optional links give way before the body does.
    expect(out.entries[0]!.body.length).toBeGreaterThan(400);
    expect("word ".repeat(2000).startsWith(out.entries[0]!.body.slice(0, -CUT.length))).toBe(true);
  });

  it("BS-5: names a requested entry it left out ahead of related refs", () => {
    const f = setup();
    const [first, second] = ["First", "Second"].map((title) => f.write({ title, body: "word ".repeat(600) }));
    for (let i = 0; i < 60; i++) f.write({ title: `Linker ${i}`, links: [{ type: "relates_to", ref: first!.ref }] });
    const out = f.get([first!.ref, second!.ref], 500, true);
    expect(size(out)).toBeLessThanOrEqual(500);
    expect(out.entries.map((e) => e.ref)).toEqual([first!.ref]);
    expect(out.hint).toContain(`Left out: ${second!.ref}`);
    expect(out.hint).toMatch(/and \d+ more/);
  });

  it("BS-5: records left-out names without shifting the ones already held", () => {
    const f = setup();
    for (let i = 0; i < 300; i++) f.write({ title: `Fact ${i}` });
    const unshift = vi.spyOn(Array.prototype, "unshift");
    let calls: number;
    try {
      f.get(["ctxd://notes/facts/"], 500);
      calls = unshift.mock.calls.length;
    } finally {
      unshift.mockRestore();
    }
    expect(calls).toBe(0);
  });

  it("BS-5: never exceeds max_tokens, and truncated is true exactly when something was left out", () => {
    const f = setup();
    const main = Array.from({ length: 4 }, (_, i) => f.write({ title: `Main ${i}` }));
    const listed = Array.from({ length: 70 }, (_, i) => f.write({ kind: "note", title: `Listed ${i}`, summary: `Listed entry ${i} ${"s".repeat(i)}`, links: [{ type: "relates_to", ref: main[0]!.ref }] }));
    const chunk = fc.constantFrom("word ", "Sentence ends. ", "\n", "\n\n", '"quoted" \\ ', "é漢😀", "x".repeat(50), "\u0001");
    // A repeated random pattern gives bodies up to about 30,000 characters.
    const body = fc.tuple(fc.array(chunk, { minLength: 1, maxLength: 30 }), fc.integer({ min: 1, max: 100 })).map(([parts, times]) => parts.join("").repeat(times).slice(0, 30_000));

    fc.assert(
      fc.property(
        fc.array(body, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 0, max: listed.length }),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 500, max: 8000 }),
        (bodies, folderSize, withFolder, related, budget) => {
          bodies.forEach((b, i) => f.setBody(main[i]!.id, b));
          listed.forEach((e, i) => f.db.prepare("UPDATE entries SET status = ? WHERE entry_id = ?").run(i < folderSize ? "active" : "archived", e.id));
          const ids = [...bodies.map((_, i) => main[i]!.ref), ...(withFolder ? ["ctxd://notes/notes/"] : [])];
          const whole = f.get(ids, 10_000_000, related);
          const out = f.get(ids, budget, related);
          expect(whole.truncated).toBe(false);
          expect(size(out)).toBeLessThanOrEqual(budget);
          const content = ({ entries, folders }: Out) => JSON.stringify({ entries, folders });
          expect(out.truncated).toBe(content(out) !== content(whole));
          expect(out.truncated).toBe(size(whole) > budget);
          expect(out.entries.length).toBeGreaterThan(0);
          for (const entry of out.entries) {
            const original = whole.entries.find((e) => e.ref === entry.ref)!;
            expect(entry.provenance).toBe(original.provenance);
            if (entry.body !== original.body) {
              expect(entry.body.endsWith(CUT)).toBe(true);
              expect(original.body.startsWith(entry.body.slice(0, -CUT.length))).toBe(true);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  }, 60_000);
});
