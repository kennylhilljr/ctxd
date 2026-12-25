import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { deterministicId, newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";
import { servePull, type PullRequest } from "../../src/sync/pull.js";
import { startSyncTriggers, type SyncTriggerOptions, type SyncTriggers } from "../../src/sync/notify.js";
import { runSync } from "../../src/cli/sync.js";

/**
 * RP-2 (sync on schedule, reconnect and local writes), RP-8 (eligible events replicate soon after
 * reconnection) and NFR-5 (convergence): the server's sync triggers against a real loopback peer
 * that serves its own database, with short timers.
 */

// Never the real Keychain.
vi.mock("../../src/sync/peer-token.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/sync/peer-token.js")>()),
  readPeerOutgoingToken: (stored: string | null) => (stored ? "token-from-keychain" : null),
}));

const now = (): string => new Date().toISOString();

function node(name: string) {
  const db = openDatabase(":memory:", { create: true });
  const nodeId = newId();
  const humanId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, ?, 'home', ?)").run(nodeId, name, now());
  db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), now());
  db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(deterministicId("scope", "sample-app"), now());
  return { db, nodeId, humanId, clock: new HlcClock(nodeId) };
}

type Node = ReturnType<typeof node>;

function write(n: Node, title: string): void {
  writeEntry(
    { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId },
    { op: "create", kind: "note", title, body: `body of ${title}`, scope: "sample-app", request_id: newId() },
  );
}

const titles = (n: Node): string[] => (n.db.prepare("SELECT title FROM entries ORDER BY title").all() as { title: string }[]).map((r) => r.title);

interface PeerBehavior {
  /** False drops every connection, as an unreachable peer would. */
  up?: () => boolean;
  /** Held before each pull response, for as long as the promise is pending. */
  beforeResponse?: () => Promise<void>;
  onNotify?: () => void;
}

/** A loopback peer that serves `hub`'s events and records what it is asked. */
async function fakePeer(hub: Node, port = 0, behavior: PeerBehavior = {}) {
  const pulls: number[] = [];
  const notifies: { at: number; authorization: string | undefined }[] = [];
  let dropped = 0;
  const server: Server = createServer((req, res) => {
    if (behavior.up && !behavior.up()) {
      req.socket.destroy();
      return;
    }
    res.on("close", () => {
      if (!res.writableFinished) dropped++;
    });
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", async () => {
      if (req.url === "/v1/notify") {
        notifies.push({ at: Date.now(), authorization: req.headers.authorization });
        behavior.onNotify?.();
        res.writeHead(202).end("{}");
        return;
      }
      pulls.push(Date.now());
      await behavior.beforeResponse?.();
      if (res.destroyed || !hub.db.open) return; // the puller gave up, or the test ended, while the response was held
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(servePull(hub.db, "home", JSON.parse(body) as PullRequest)));
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  cleanups.push(close);
  const bound = (server.address() as AddressInfo).port;
  return { pulls, notifies, port: bound, url: `http://127.0.0.1:${bound}`, close, dropped: () => dropped };
}

function addPeer(n: Node, url: string, name = "node-b"): void {
  n.db.prepare(
    "INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES (?, ?, ?, 'home', ?, 'keychain:peer-outgoing/test', ?)",
  ).run(newId(), name, url, newId(), now());
}

function start(n: Node, overrides: Partial<SyncTriggerOptions> = {}): SyncTriggers {
  const triggers = startSyncTriggers({
    db: n.db,
    nodeId: n.nodeId,
    flags: new Map([["sync", true]]),
    intervalMs: 60_000,
    pollMs: 20,
    retryMs: 40,
    notifyMinMs: 300,
    pull: (peerName, signal) => runSync(n.db, n.nodeId, peerName, undefined, undefined, signal),
    ...overrides,
  });
  cleanups.push(async () => triggers.stop());
  return triggers;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const until = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: 4000, interval: 10 });

let cleanups: (() => Promise<void>)[] = [];
beforeEach(() => {
  cleanups = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe("sync triggers (RP-2, RP-8, NFR-5)", () => {
  it("RP-2: pulls from every active peer at start, and not from a revoked one", async () => {
    const [a, b, c] = [node("node-a"), node("node-b"), node("node-c")];
    write(b, "from b");
    write(c, "from c");
    const [peerB, peerC, revoked] = [await fakePeer(b), await fakePeer(c), await fakePeer(node("node-d"))];
    addPeer(a, peerB.url);
    addPeer(a, peerC.url, "node-c");
    addPeer(a, revoked.url, "node-d");
    a.db.prepare("UPDATE peers SET revoked_at = ? WHERE name = 'node-d'").run(now());

    start(a);

    await until(() => expect(titles(a)).toEqual(["from b", "from c"]));
    await sleep(100);
    expect([peerB.pulls.length, peerC.pulls.length, revoked.pulls.length]).toEqual([1, 1, 0]);
  });

  it("RP-2: pulls again after each interval", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);

    start(a, { intervalMs: 80 });

    await until(() => expect(peer.pulls.length).toBeGreaterThanOrEqual(3));
  });

  it("RP-2: a local write sends one notify to each active peer with its outgoing token", async () => {
    const [a, b, c] = [node("node-a"), node("node-b"), node("node-c")];
    write(a, "written before start");
    const [peerB, peerC] = [await fakePeer(b), await fakePeer(c)];
    addPeer(a, peerB.url);
    addPeer(a, peerC.url, "node-c");

    start(a);
    await sleep(100);
    expect(peerB.notifies).toHaveLength(0);
    write(a, "written while running");

    await until(() => expect([peerB.notifies.length, peerC.notifies.length]).toEqual([1, 1]));
    await sleep(400);
    expect([peerB.notifies.length, peerC.notifies.length]).toEqual([1, 1]);
    expect(peerB.notifies[0]!.authorization).toBe("Bearer token-from-keychain");
    const logged = [console.log, console.error].flatMap((fn) => vi.mocked(fn).mock.calls.flat()).join(" ");
    expect(logged).not.toContain("token-from-keychain");
  });

  it("RP-2: a burst of writes is limited to one notify per window, and the last write is still announced", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);
    start(a);

    const begun = Date.now();
    let lastWriteAt = 0;
    for (let i = 0; i < 10; i++) {
      write(a, `burst ${i}`);
      lastWriteAt = Date.now();
      await sleep(30);
    }

    await until(() => expect(peer.notifies.at(-1)?.at ?? 0).toBeGreaterThanOrEqual(lastWriteAt));
    await sleep(400);
    expect(peer.notifies.length).toBeGreaterThanOrEqual(2);
    expect(peer.notifies.length).toBeLessThanOrEqual(Math.floor((peer.notifies.at(-1)!.at - begun) / 300) + 1);
  });

  it("NFR-5: events received from a peer cause no notify, so two nodes cannot trigger each other", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    write(b, "first from b");
    const peer = await fakePeer(b);
    addPeer(a, peer.url);

    start(a, { intervalMs: 60 });
    await until(() => expect(titles(a)).toEqual(["first from b"]));
    write(b, "second from b");
    await until(() => expect(titles(a)).toEqual(["first from b", "second from b"]));
    await sleep(100);

    expect(peer.notifies).toHaveLength(0);
  });

  it("RP-8, NFR-5: a failed pull is retried with a growing delay, and a returning peer converges long before the interval", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    write(b, "written during the partition");
    const down = await fakePeer(b);
    await down.close();
    addPeer(a, down.url);
    const attempts: number[] = [];
    start(a, {
      pull: (peerName) => {
        attempts.push(Date.now());
        return runSync(a.db, a.nodeId, peerName);
      },
    });

    await until(() => expect(attempts.length).toBeGreaterThanOrEqual(4));
    // 40, 80 and 160 ms, less a little timer slack.
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(70);
    expect(attempts[3]! - attempts[2]!).toBeGreaterThanOrEqual(150);

    await fakePeer(b, down.port);
    await until(() => expect(titles(a)).toEqual(["written during the partition"]));
  });

  it("RP-8: the retry delay never exceeds the normal interval", async () => {
    const a = node("node-a");
    addPeer(a, "http://127.0.0.1:9");
    let attempts = 0;
    start(a, {
      intervalMs: 50,
      retryMs: 40,
      pull: async () => {
        attempts++;
        return 1;
      },
    });

    // Uncapped doubling would allow only five attempts in this time (0, 40, 120, 280, 600 ms).
    await sleep(900);
    expect(attempts).toBeGreaterThanOrEqual(8);
  });

  it.each([
    { outcome: "failed", code: 1 },
    { outcome: "successful", code: 0 },
  ])("RP-2, RP-8: the next pull after a $outcome one is on time even when local writes are polled less often", async ({ code }) => {
    const a = node("node-a");
    addPeer(a, "http://127.0.0.1:9");
    const attempts: number[] = [];
    start(a, {
      intervalMs: 150,
      retryMs: 110,
      pollMs: 1000,
      pull: async () => {
        attempts.push(Date.now());
        return code;
      },
    });

    await until(() => expect(attempts.length).toBeGreaterThanOrEqual(6));
    const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
    // Never later than the 150 ms interval, with slack for a loaded runner but well short of one poll.
    expect(Math.max(...gaps)).toBeLessThan(450);
  });

  it("RP-2: a peer revoked while running is not pulled again, and is pulled at once when it is active again", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);
    start(a, { intervalMs: 60 });
    await until(() => expect(peer.pulls.length).toBeGreaterThanOrEqual(2));

    a.db.prepare("UPDATE peers SET revoked_at = ?").run(now());
    await sleep(50);
    const pulled = peer.pulls.length;
    await sleep(200);
    expect(peer.pulls.length).toBe(pulled);

    a.db.prepare("UPDATE peers SET revoked_at = NULL").run();
    await until(() => expect(peer.pulls.length).toBeGreaterThan(pulled));
  });

  it("RP-2: revoking and reactivating a peer does not shorten the time between two notifications to it", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);
    start(a, { intervalMs: 40, notifyMinMs: 800 });
    write(a, "announced before the revocation");
    await until(() => expect(peer.notifies).toHaveLength(1));

    a.db.prepare("UPDATE peers SET revoked_at = ?").run(now());
    await sleep(120); // long enough for a scheduled pull to see the revocation
    const pulled = peer.pulls.length;
    a.db.prepare("UPDATE peers SET revoked_at = NULL").run();
    await until(() => expect(peer.pulls.length).toBeGreaterThan(pulled));
    write(a, "written inside the window");

    await until(() => expect(peer.notifies).toHaveLength(2));
    // The 800 ms window, less a little slack for when each request arrived.
    expect(peer.notifies[1]!.at - peer.notifies[0]!.at).toBeGreaterThanOrEqual(750);
  });

  it("RP-2: a write is still announced when reading the peers fails once", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);
    start(a);
    await until(() => expect(a.db.prepare("SELECT last_synced_at FROM peers").pluck().get()).not.toBeNull());

    write(a, "written before a failed peer read");
    const prepare = a.db.prepare.bind(a.db);
    let failures = 0;
    vi.spyOn(a.db, "prepare").mockImplementation(((sql: string) => {
      if (failures === 0 && sql.includes("FROM peers")) {
        failures++;
        throw new Error("database is locked");
      }
      return prepare(sql);
    }) as never);

    await until(() => expect(peer.notifies).toHaveLength(1));
    expect(failures).toBe(1);
  });

  it("RP-2: with the sync flag off, neither pulls nor notifies", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);

    start(a, { flags: new Map([["sync", false]]), intervalMs: 40 });
    write(a, "written with sync off");
    await sleep(150);

    expect([peer.pulls.length, peer.notifies.length]).toEqual([0, 0]);
  });

  it("RP-2: stopping ends pulls and notifications", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    const peer = await fakePeer(b);
    addPeer(a, peer.url);
    const triggers = start(a, { intervalMs: 40 });
    await until(() => expect(peer.pulls.length).toBeGreaterThanOrEqual(1));

    await triggers.stop();
    await sleep(50);
    const pulled = peer.pulls.length;
    write(a, "written after stop");
    await sleep(150);

    expect([peer.pulls.length, peer.notifies.length]).toEqual([pulled, 0]);
  });

  it("RP-2: stopping cancels a pull whose response the peer is holding, and waits for it to end", async () => {
    const [a, b] = [node("node-a"), node("node-b")];
    write(b, "held back by the peer");
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const peer = await fakePeer(b, 0, { beforeResponse: () => held });
    addPeer(a, peer.url);
    let settled = false;
    const triggers = start(a, {
      pull: (peerName, signal) =>
        runSync(a.db, a.nodeId, peerName, undefined, undefined, signal).finally(() => {
          settled = true;
        }),
    });
    await until(() => expect(peer.pulls).toHaveLength(1));
    vi.mocked(console.error).mockClear(); // the unbound-peer warning of the pull itself

    await triggers.stop();

    expect(settled).toBe(true);
    await until(() => expect(peer.dropped()).toBe(1));
    release();
    await sleep(50);
    expect(titles(a)).toEqual([]);
    expect(console.error).not.toHaveBeenCalled(); // a cancelled pull is not reported as a failure
  });
});

type Step =
  | { kind: "create"; node: 0 | 1 }
  | { kind: "edit"; node: 0 | 1; pick: number }
  | { kind: "link"; node: 0 | 1; up: boolean }
  | { kind: "delay"; node: 0 | 1; ms: number }
  | { kind: "wait"; ms: number };

const eventIds = (n: Node): unknown[] => n.db.prepare("SELECT event_id FROM events ORDER BY event_id").pluck().all();
const state = (n: Node): unknown => ({
  entries: n.db.prepare("SELECT * FROM entries ORDER BY entry_id").all(),
  siblings: n.db.prepare("SELECT DISTINCT entry_id, part, reason FROM entry_siblings ORDER BY entry_id, part, reason").all(),
});

/** Two nodes with running triggers, each reachable through a listener that pulls back when notified, as the sync server does. */
async function linkedPair() {
  const nodes = [node("node-a"), node("node-b")] as const;
  const up = [true, true];
  const delay = [0, 0];
  const pulls = new Set<Promise<unknown>>();
  const listen = (i: 0 | 1) =>
    fakePeer(nodes[i], 0, {
      up: () => up[i]!,
      beforeResponse: () => sleep(delay[i]!),
      onNotify: () => {
        const pull = runSync(nodes[i].db, nodes[i].nodeId, undefined).finally(() => pulls.delete(pull));
        pulls.add(pull);
      },
    });
  const listeners = [await listen(0), await listen(1)] as const;
  addPeer(nodes[0], listeners[1].url, "node-b");
  addPeer(nodes[1], listeners[0].url, "node-a");
  const triggers = nodes.map((n) => start(n, { intervalMs: 100, pollMs: 5, retryMs: 10, notifyMinMs: 20 }));
  const close = async (): Promise<void> => {
    await Promise.all(triggers.map((t) => t.stop()));
    await Promise.all(pulls);
    await Promise.all(listeners.map((l) => l.close()));
    for (const n of nodes) n.db.close();
  };
  return { nodes, up, delay, listeners, close };
}

describe("sync triggers converge (property)", () => {
  const side = fc.constantFrom(0 as const, 1 as const);
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("create" as const), node: side }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("edit" as const), node: side, pick: fc.nat() }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("link" as const), node: side, up: fc.boolean() }) },
    { weight: 1, arbitrary: fc.record({ kind: fc.constant("delay" as const), node: side, ms: fc.nat({ max: 25 }) }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 1, max: 40 }) }) },
  );

  it("NFR-5, RP-8: two nodes converge after any mix of writes, outages and slow deliveries, with no notification loop", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 25 }), async (steps) => {
        const { nodes, up, delay, listeners, close } = await linkedPair();
        const writes = [0, 0];
        try {
          for (const [i, s] of steps.entries()) {
            if (s.kind === "wait") await sleep(s.ms);
            else if (s.kind === "link") up[s.node] = s.up;
            else if (s.kind === "delay") delay[s.node] = s.ms;
            else if (s.kind === "create") {
              write(nodes[s.node], `step ${i}`);
              writes[s.node]!++;
            } else {
              const n = nodes[s.node];
              const known = n.db.prepare("SELECT entry_id, title, content_rev FROM entries ORDER BY entry_id").all() as { entry_id: string; title: string; content_rev: string }[];
              const target = known[s.pick % known.length];
              if (!target) continue;
              writeEntry(
                { db: n.db, clock: n.clock, nodeId: n.nodeId, clientId: n.humanId },
                { scope: "sample-app", kind: "note", id: target.entry_id, expected_rev: target.content_rev, title: target.title, body: `edited in step ${i}`, request_id: newId() } as never,
              );
              writes[s.node]!++;
            }
          }

          up.fill(true);
          const own = nodes.map((n) => n.db.prepare("SELECT event_id FROM events WHERE origin_node = ?").pluck().all(n.nodeId) as string[]);
          await until(() => {
            expect(eventIds(nodes[0])).toEqual(own.flat().sort());
            expect(eventIds(nodes[1])).toEqual(own.flat().sort());
          });
          expect(state(nodes[0])).toEqual(state(nodes[1]));

          // Once the last write is announced, nothing more is: received events never cause a notify.
          await sleep(60);
          const announced = listeners.map((l) => l.notifies.length);
          await sleep(80);
          expect(listeners.map((l) => l.notifies.length)).toEqual(announced);
          expect(announced[1]).toBeLessThanOrEqual(writes[0]!);
          expect(announced[0]).toBeLessThanOrEqual(writes[1]!);
        } finally {
          await close();
        }
      }),
      { numRuns: 25 },
    );
  }, 120_000);
});
