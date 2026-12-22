import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeHlc, encodeHlc, HlcClock } from "../../src/core/hlc.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { MAX_MERGED_HLC_AHEAD_MS } from "../../src/store/hlc.js";
import { writeEntry, type WriteContext } from "../../src/store/write.js";
import { configSchema } from "../../src/config/config.js";
import { checkFutureEvents, checkSyncRejections, formatDoctorCheck, isDoctorFailure, runDoctor } from "../../src/cli/doctor.js";

/**
 * #250, RP-AC-1, Spec 7.3 (Operations 12): `ctxd doctor` names each replicated event held because its
 * hlc is far ahead of the wall clock, and warns about events stored that far ahead before the receive
 * bound existed, without changing the database.
 */

const HOUR = 3_600_000;
const iso = () => new Date().toISOString();

function db() {
  const d = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  d.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'n', 'home', ?)").run(nodeId, iso());
  d.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), iso());
  d.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(deterministicId("scope", "sample-app"), iso());
  const ctx = (wall: () => number, id = nodeId): WriteContext => ({ db: d, clock: new HlcClock(id, wall), nodeId: id, clientId: humanId, flags: new Map() });
  return { db: d, nodeId, ctx };
}

function reject(d: ReturnType<typeof db>["db"], peer: string, eventId: string, origin: string | null, reason: string, at: string) {
  d.prepare("INSERT INTO sync_rejections (peer_node, event_id, origin_node, origin_seq, entry_id, raw, reason, first_rejected_at, last_rejected_at) VALUES (?, ?, ?, 1, NULL, '{}', ?, ?, ?)")
    .run(peer, eventId, origin, reason, at, at);
}

const ahead = (physical: number, skew = physical) => `hlc_ahead physical_ms=${physical} skew_ms=${skew} limit_ms=${MAX_MERGED_HLC_AHEAD_MS}`;

function snapshot(d: ReturnType<typeof db>["db"]) {
  return JSON.stringify([d.prepare("SELECT * FROM events ORDER BY event_id").all(), d.prepare("SELECT * FROM sync_rejections ORDER BY event_id").all()]);
}

describe("ctxd doctor reports events far ahead of the wall clock (#250, RP-AC-1)", () => {
  it("names every held event behind one peer, even when an unrelated rejection is the latest", () => {
    const { db: d } = db();
    const now = Date.now();
    reject(d, "hub", "ev-a", "origin-a", ahead(now + 48 * HOUR), "2026-01-01T00:00:00Z");
    reject(d, "hub", "ev-b", "origin-b", ahead(now + 30 * HOUR), "2026-01-01T00:00:01Z");
    reject(d, "hub", "ev-c", "origin-a", "Payload hash mismatch on event ev-c", "2026-01-01T00:00:02Z");
    const before = snapshot(d);

    const check = checkSyncRejections(d);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("hub: 3 rejected");
    expect(check.detail).toContain("latest reason: Payload hash mismatch");
    expect(check.detail).toMatch(/held for clock skew: ev-a from hub \(origin origin-a, 4[78]\.\dh ahead, still beyond the bound\), ev-b from hub \(origin origin-b, (29\.9|30\.0)h ahead, still beyond the bound\)$/);
    expect(check.detail).not.toContain("\n");
    expect(snapshot(d)).toBe(before);
  });

  it("says a hold is within the bound once the clock has caught up", () => {
    const { db: d } = db();
    reject(d, "hub", "ev-a", "origin-a", ahead(Date.now() + 2 * HOUR, 26 * HOUR), iso());
    expect(checkSyncRejections(d).detail).toMatch(/ev-a from hub \(origin origin-a, [12]\.\dh ahead, within the bound now, applies on the next pull\)/);
  });

  it("ignores a reason that only looks like a hold (peer text cannot forge one)", () => {
    const { db: d } = db();
    reject(d, "hub", "ev-x", "origin-a", "Invalid HLC on event hlc_ahead physical_ms=1 ", iso());
    expect(checkSyncRejections(d).detail).not.toContain("held for clock skew");
  });

  it("warns about stored events beyond the bound, deferred rows included, without blocking local writes", () => {
    const f = db();
    const wall = Date.now();
    const peer = newId();
    // Exactly at the bound is not reported.
    writeEntry(f.ctx(() => wall + MAX_MERGED_HLC_AHEAD_MS, peer), { scope: "sample-app", kind: "note", title: "At bound", body: "Body", request_id: newId() });
    const atBound = f.db.prepare("SELECT hlc FROM events ORDER BY hlc DESC LIMIT 1").get() as { hlc: string };
    expect(atBound.hlc).toBe(encodeHlc({ physical: wall + MAX_MERGED_HLC_AHEAD_MS, counter: 0, node: peer }));
    writeEntry(f.ctx(() => wall + 48 * HOUR, peer), { scope: "sample-app", kind: "note", title: "Far ahead", body: "Body", request_id: newId() });
    const future = f.db.prepare("SELECT event_id, hlc FROM events ORDER BY hlc DESC LIMIT 1").get() as { event_id: string; hlc: string };
    // A deferred (materialized = 0) row is reported too.
    f.db.prepare("UPDATE events SET materialized = 0 WHERE event_id = ?").run(future.event_id);
    const before = snapshot(f.db);

    const check = checkFutureEvents(f.db, wall);
    expect(check).toMatchObject({ ok: false, warning: true });
    expect(check.detail).toMatch(new RegExp(`^1 stored event\\(s\\) more than 24h ahead of the wall clock; local writes skip them until the clock catches up: ${future.event_id} \\(origin ${peer}, 48\\.0h ahead\\)$`));
    expect(isDoctorFailure(check)).toBe(false);
    expect(formatDoctorCheck(check)).toMatch(/^WARN future events: /);
    expect(snapshot(f.db)).toBe(before);

    // A local write still succeeds and is not dragged past the bound.
    writeEntry(f.ctx(() => wall), { scope: "sample-app", kind: "note", title: "Local", body: "Body", request_id: newId() });
    const local = f.db.prepare("SELECT hlc FROM events WHERE origin_node = ? ORDER BY origin_seq DESC LIMIT 1").get(f.nodeId) as { hlc: string };
    expect(decodeHlc(local.hlc).physical).toBeLessThanOrEqual(wall + MAX_MERGED_HLC_AHEAD_MS);

    // Once the clock catches up, the warning clears.
    expect(checkFutureEvents(f.db, wall + 24 * HOUR)).toMatchObject({ ok: true });
  });

  it("is OK with no future events and is part of every doctor run", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-doctor-hlc-"));
    const d = openDatabase(join(dataDir, "ctxd.db"), { create: true });
    expect(checkFutureEvents(d)).toEqual({ name: "future events", ok: true, detail: "no stored event is more than 24h ahead of the wall clock" });
    const config = configSchema.parse({ node: { name: "n", role: "home" } });
    const execFile = (() => "FileVault is On.\n") as unknown as typeof import("node:child_process").execFileSync;
    const checks = await runDoctor(d, config, { configPath: join(dataDir, "config.toml"), dataDir, home: mkdtempSync(join(tmpdir(), "ctxd-home-")), execFile });
    expect(checks.map((c) => c.name)).toContain("future events");
    d.close();
  });
});
