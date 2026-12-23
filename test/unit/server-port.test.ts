import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";
import { startServer } from "../../src/server/mcp.js";
import { startSyncServer } from "../../src/server/sync.js";
import { openDatabase } from "../../src/store/db.js";

/**
 * #350: tests start the listeners on port 0 so two suites on one host never share a port. That only
 * works if each listener reports the port the OS actually bound.
 */

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-server-port-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(join(dir, "ctxd.db"), { create: true });
  cleanup.push(() => db.close());
  const nodeId = newId();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
  return { db, nodeId };
}

describe("listeners started on port 0 report the port they bound (#350)", () => {
  it("the MCP listener answers /healthz on the port it reports", async () => {
    const { db, nodeId } = freshDb();
    const server = await startServer({ db, nodeId, listen: "127.0.0.1:0" });
    cleanup.push(() => server.close());
    expect(server.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${server.port}/healthz`, { headers: { connection: "close" } });
    expect(res.status).toBe(200);
  });

  it("the sync listener answers on the port it reports, and two of them get different ports", async () => {
    const first = freshDb();
    const second = freshDb();
    const a = await startSyncServer({ db: first.db, nodeId: first.nodeId, listen: "127.0.0.1:0" });
    cleanup.push(() => a.close());
    const b = await startSyncServer({ db: second.db, nodeId: second.nodeId, listen: "127.0.0.1:0" });
    cleanup.push(() => b.close());
    expect(a.port).toBeGreaterThan(0);
    expect(b.port).not.toBe(a.port);
    // No bearer token: the listener itself answers 401, which proves it is the one on that port.
    const res = await fetch(`http://127.0.0.1:${a.port}/v1/pull`, { method: "POST", body: "{}", headers: { connection: "close" } });
    expect(res.status).toBe(401);
  });

  it("reports the configured port when one is given", async () => {
    const { db, nodeId } = freshDb();
    const probe = await startSyncServer({ db, nodeId, listen: "127.0.0.1:0" });
    const port = probe.port;
    await probe.close();
    const server = await startServer({ db, nodeId, listen: `127.0.0.1:${port}` });
    cleanup.push(() => server.close());
    expect(server.port).toBe(port);
  });
});
