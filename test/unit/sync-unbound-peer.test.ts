import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The keychain is replaced so `ctxd sync` resolves a token for every peer without touching the real one.
vi.mock("../../src/sync/peer-token.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/sync/peer-token.js")>()),
  readPeerOutgoingToken: (stored: string | null) => (stored ? "token-from-keychain" : null),
}));

const { runInit } = await import("../../src/cli/init.js");
const { runSync } = await import("../../src/cli/sync.js");
const { openDatabase } = await import("../../src/store/db.js");

/** RP-20: an existing unbound peer keeps syncing; `ctxd sync` warns about it but still pulls from it. */

const scratch: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ctxd sync and an unbound peer", () => {
  it("still pulls from an existing unbound peer, and warns about it (RP-AC-21)", async () => {
    const root = mkdtempSync(join(tmpdir(), "ctxd-sync-unbound-")); scratch.push(root);
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(runInit({ configPath: join(root, "config.toml"), dataDir: join(root, "data"), name: "node-a" })).toBe(0);
    const db = openDatabase(join(root, "data", "ctxd.db"));
    db.prepare("INSERT INTO peers (peer_id, name, url, role, incoming_token_hash, outgoing_token, created_at) VALUES ('peer-1', 'node-c', 'http://127.0.0.1:9', 'home', 'h', 'keychain:peer-outgoing/peer-1', ?)")
      .run(new Date().toISOString());
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((msg: string) => { errors.push(msg); });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ events: [], through: {}, more: false }));
    const node = db.prepare("SELECT node_id FROM nodes LIMIT 1").get() as { node_id: string };

    expect(await runSync(db, node.node_id, undefined)).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain("127.0.0.1:9");
    expect(errors.join("\n")).toMatch(/warning: .*node-c.*not key-bound/);
    db.close();
  });
});
