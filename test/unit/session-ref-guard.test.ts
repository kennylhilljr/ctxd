import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { dispatchWithDb } from "../../src/cli/hook.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { checkpointPath, isSafeSessionRef, readCheckpoint, sessionStatePath } from "../../src/hooks/checkpoint.js";
import { sessionEndTicketPath } from "../../src/hooks/writeMoments.js";
import { sourcesFilePath } from "../../src/hooks/sourcesCard.js";
import "../../src/hooks/handlers.js";

/** #317: a hook session id is untrusted stdin and must never name a file outside <dataDir>/sessions. */

const CRAFTED = "claude-code:x/../../../tmp/victim";

describe("isSafeSessionRef", () => {
  it("accepts ordinary refs and rejects separators, NUL and leading dots", () => {
    expect(isSafeSessionRef("claude-code:abc-123")).toBe(true);
    for (const bad of ["", CRAFTED, "claude-code:x\\y", "claude-code:a\0b", ".hidden"]) expect(isSafeSessionRef(bad)).toBe(false);
  });
});

describe("session state path builders", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ctxd-session-ref-paths-"));

  it("sessionStatePath and checkpointPath keep the naming and throw on an unsafe ref", () => {
    expect(sessionStatePath(dataDir, "claude-code:abc", ".json")).toBe(join(dataDir, "sessions", "claude-code-abc.json"));
    expect(() => sessionStatePath(dataDir, CRAFTED, ".json")).toThrow("unsafe session ref");
    expect(() => checkpointPath(dataDir, CRAFTED)).toThrow("unsafe session ref");
  });

  it("sessionEndTicketPath keeps the naming and throws on an unsafe ref", () => {
    expect(sessionEndTicketPath(dataDir, "claude-code:abc", 1)).toBe(join(dataDir, "sessions", "claude-code-abc.1.ticket.json"));
    expect(() => sessionEndTicketPath(dataDir, "claude-code:x/../../victim", 1)).toThrow("unsafe session ref");
  });

  it("readCheckpoint and sourcesFilePath return undefined for an unsafe ref without throwing", () => {
    expect(readCheckpoint(dataDir, "claude-code:x/../../victim")).toBeUndefined();
    expect(sourcesFilePath(dataDir, "claude-code:x/../../victim")).toBeUndefined();
  });
});

describe("dispatchWithDb drops an unsafe session id", () => {
  function fixture() {
    const db = openDatabase(join(mkdtempSync(join(tmpdir(), "ctxd-session-ref-db-")), "ctxd.db"), { create: true });
    const nodeId = newId();
    const at = new Date().toISOString();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'air', 'home', ?)").run(nodeId, at);
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'claude-code', 'anthropic', ?, ?, ?)").run(
      newId(),
      nodeId,
      newId(),
      at,
    );
    const root = mkdtempSync(join(tmpdir(), "ctxd-session-ref-"));
    const dataDir = join(root, "data");
    mkdirSync(dataDir);
    return { db, root, dataDir };
  }

  it("writes nothing outside the data dir and creates no sessions row", async () => {
    const { db, root, dataDir } = fixture();
    const result = await dispatchWithDb(db, "stop", CLAUDE_CODE_ADAPTER, "claude-code", undefined, "/tmp", { session_id: "x/../../../victim", cwd: "/tmp" }, {}, dataDir, undefined);
    expect(result).toBeUndefined();
    expect(readdirSync(root)).toEqual(["data"]);
    expect(existsSync(join(dataDir, "sessions"))).toBe(false);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(0);
  });

  it("control: a safe session id still writes its checkpoint under sessions", async () => {
    const { db, dataDir } = fixture();
    await dispatchWithDb(db, "stop", CLAUDE_CODE_ADAPTER, "claude-code", undefined, "/tmp", { session_id: "good-1", cwd: "/tmp" }, {}, dataDir, undefined);
    expect(existsSync(join(dataDir, "sessions", "claude-code-good-1.checkpoint.json"))).toBe(true);
  });
});
