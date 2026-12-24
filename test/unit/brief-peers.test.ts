import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";
import { HlcClock } from "../../src/core/hlc.js";
import { openDatabase } from "../../src/store/db.js";
import type { RequestContext } from "../../src/server/context.js";
import { assembleBrief } from "../../src/brief/assemble.js";

/** RP-7: briefs report the last successful sync time per peer. */

const PREFIX = "Last successful sync: ";

function setup(flags?: Map<string, boolean>): { db: Database.Database; ctx: RequestContext } {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-brief-peers-")), "ctxd.db"), { create: true });
  const nodeId = newId();
  const clientId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'notes', ?)").run(newId(), at);
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(clientId, nodeId, newId(), at);
  return { db, ctx: { db, clock: new HlcClock(nodeId), nodeId, clientId, clientName: "human", vendor: "human", assumedPools: [], flags } };
}

function ago(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function addPeer(db: Database.Database, name: string, lastSyncedAt: string | null, revokedAt: string | null = null): void {
  db.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at, last_synced_at, revoked_at) VALUES (?, ?, ?, 'home', ?, ?, ?, ?, ?)",
  ).run(newId(), name, `https://${name}.example/ctxd-sync`, newId(), `keychain:${name}-ref`, ago(60 * 24 * 30), lastSyncedAt, revokedAt);
}

function brief(ctx: RequestContext, size: "micro" | "normal" = "normal"): { notices: string[]; brief: string; sync: unknown } {
  return assembleBrief(ctx, { scope: "notes", size }) as { notices: string[]; brief: string; sync: unknown };
}

function peerLine(out: { brief: string }): string | undefined {
  return out.brief.split("\n").find((l) => l.startsWith(PREFIX));
}

describe("per-peer sync freshness in the brief (RP-7)", () => {
  it("RP-7: with no peers, adds nothing", () => {
    const { ctx } = setup();
    const out = brief(ctx);
    expect(out.notices).toEqual([]);
    expect(out.brief).toBe("");
    expect(out.sync).toBeNull();
  });

  it("RP-7: lists two peers with their own times, stalest first, by name only", () => {
    const { db, ctx } = setup();
    const recent = ago(2);
    const old = ago(180);
    addPeer(db, "laptop", recent);
    addPeer(db, "hub", old);
    const out = brief(ctx);
    expect(peerLine(out)).toBe(`${PREFIX}hub ${old.slice(0, 16)}Z, laptop ${recent.slice(0, 16)}Z.`);
    expect(JSON.stringify(out)).not.toMatch(/https:|\.example|keychain|-ref/);
  });

  it("RP-7: marks a peer that never synced and puts it first", () => {
    const { db, ctx } = setup();
    const recent = ago(2);
    addPeer(db, "laptop", recent);
    addPeer(db, "hub", null);
    expect(peerLine(brief(ctx))).toBe(`${PREFIX}hub never, laptop ${recent.slice(0, 16)}Z.`);
  });

  it("RP-7: leaves out revoked peers", () => {
    const { db, ctx } = setup();
    addPeer(db, "laptop", ago(2));
    addPeer(db, "old-hub", null, ago(1));
    expect(peerLine(brief(ctx))).not.toContain("old-hub");
  });

  it("RP-7: with only revoked peers, adds nothing", () => {
    const { db, ctx } = setup();
    addPeer(db, "old-hub", ago(5), ago(1));
    expect(brief(ctx).brief).toBe("");
  });

  it("RP-7: size limit, names the five stalest and counts the rest", () => {
    const { db, ctx } = setup();
    // peer-00 is the most recent, peer-39 the stalest
    for (let i = 0; i < 40; i++) addPeer(db, `peer-${String(i).padStart(2, "0")}`, ago(i + 1));
    for (const size of ["micro", "normal"] as const) {
      const line = peerLine(brief(ctx, size))!;
      expect(line.match(/peer-\d\d/g)).toEqual(["peer-39", "peer-38", "peer-37", "peer-36", "peer-35"]);
      expect(line).toMatch(/, \+35 more\.$/);
    }
  });

  it("RP-7: size limit, long peer names are clipped and the brief stays within budget", () => {
    const { db, ctx } = setup();
    for (let i = 0; i < 8; i++) addPeer(db, `${i}-${"x".repeat(2000)}`, null);
    const out = brief(ctx, "micro");
    expect(peerLine(out)!.length).toBeLessThan(400);
    expect(out.notices.join(" ").length + 2 + out.brief.length).toBeLessThanOrEqual(3000);
  });

  it("RP-7: long names sharing a prefix keep their distinguishing ends", () => {
    const { db, ctx } = setup();
    const recent = ago(2);
    addPeer(db, "shared-development-environment-workstation-01", null);
    addPeer(db, "shared-development-environment-workstation-02", recent);
    const line = peerLine(brief(ctx))!;
    expect(line).toMatch(/workstation-01 never, /);
    expect(line).toContain(`workstation-02 ${recent.slice(0, 16)}Z.`);
  });

  it("RP-7: long names differing only in the middle are numbered apart, even when one is not shown", () => {
    const { db, ctx } = setup();
    const name = (middle: string) => `${"a".repeat(30)}${middle}${"z".repeat(30)}`;
    addPeer(db, name("1"), ago(1));
    addPeer(db, name("2"), null);
    for (let i = 0; i < 4; i++) addPeer(db, `peer-${i}`, ago(10 + i));
    const clipped = `${"a".repeat(19)}…${"z".repeat(20)}`;
    const line = peerLine(brief(ctx))!;
    expect(line).toContain(`${clipped} #2 never`);
    expect(line).not.toContain(`${clipped} #1`);
    expect(line).toMatch(/\+1 more\.$/);
  });

  it("RP-7: with sync off, keeps the output without the per-peer list", () => {
    const { db, ctx } = setup(new Map([["sync", false]]));
    addPeer(db, "laptop", ago(2));
    expect(brief(ctx).brief).toBe("");
  });
});
