import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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

/** A loopback peer that serves `hub`'s events and records what it is asked. */
async function fakePeer(hub: Node, port = 0) {
  const pulls: number[] = [];
  const notifies: { at: number; authorization: string | undefined }[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      if (req.url === "/v1/notify") {
        notifies.push({ at: Date.now(), authorization: req.headers.authorization });
        res.writeHead(202).end("{}");
        return;
      }
      pulls.push(Date.now());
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
  return { pulls, notifies, port: bound, url: `http://127.0.0.1:${bound}`, close };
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
    pull: (peerName) => runSync(n.db, n.nodeId, peerName),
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

    triggers.stop();
    await sleep(50);
    const pulled = peer.pulls.length;
    write(a, "written after stop");
    await sleep(150);

    expect([peer.pulls.length, peer.notifies.length]).toEqual([pulled, 0]);
  });
});
