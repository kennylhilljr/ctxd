import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { clientInfoOf } from "../../src/tools/support.js";
import type { RequestContext } from "../../src/server/context.js";

/** #268: clientInfoOf must carry the client's stored tags so tag-based pool membership counts. */
describe("clientInfoOf", () => {
  function fixture(): { db: ReturnType<typeof openDatabase>; nodeId: string; clientId: string } {
    const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-client-info-")), "ctxd.db"), { create: true });
    const nodeId = newId();
    const created = new Date().toISOString();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, created);
    const clientId = newId();
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(
      clientId,
      nodeId,
      newId(),
      created,
    );
    db.prepare("UPDATE clients SET tags = ? WHERE client_id = ?").run(JSON.stringify(["dev", "ops"]), clientId);
    return { db, nodeId, clientId };
  }

  function ctxOf(f: ReturnType<typeof fixture>, clientId: string): RequestContext {
    return { db: f.db, clock: new HlcClock(f.nodeId), nodeId: f.nodeId, clientId, clientName: "claude-code", vendor: "anthropic", assumedPools: [] };
  }

  it("returns the tags stored in clients.tags", () => {
    const f = fixture();
    expect(clientInfoOf(ctxOf(f, f.clientId))).toEqual({ id: f.clientId, vendor: "anthropic", tags: ["dev", "ops"] });
  });

  it("returns no tags for a client with no clients row", () => {
    const f = fixture();
    const unknown = newId();
    expect(clientInfoOf(ctxOf(f, unknown))).toEqual({ id: unknown, vendor: "anthropic", tags: [] });
  });
});
