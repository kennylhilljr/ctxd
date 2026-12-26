import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatchWithDb } from "../../src/cli/hook.js";
import { loadConfig } from "../../src/config/config.js";
import { newId } from "../../src/core/ids.js";
import { ADAPTERS } from "../../src/hooks/adapters.js";
import "../../src/hooks/handlers.js"; // registers HOOK_HANDLERS["pre-tool-use"]
import { openDatabase } from "../../src/store/db.js";

/**
 * FS-7: the path guard covers the mirror folder named in config. The folder here sits outside the
 * data directory, so only the `mirror.dir` setting can be what blocks it.
 */

const scratch: string[] = [];
const dbs: Database.Database[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(mirrorSetting?: (home: string) => string) {
  const base = mkdtempSync(join(tmpdir(), "ctxd-guard-mirror-"));
  scratch.push(base);
  const home = join(base, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  const mirror = join(home, "notes-mirror");
  const dataDir = join(base, "data");
  const configPath = join(base, "config.toml");
  writeFileSync(
    configPath,
    `[node]\nname = "node-a"\nrole = "home"\ndata_dir = "${dataDir}"\n[mirror]\nenabled = true\ndir = "${mirrorSetting?.(home) ?? mirror}"\n`,
  );
  const config = loadConfig(configPath);

  const db = openDatabase(join(base, "ctxd.db"), { create: true });
  dbs.push(db);
  const nodeId = newId();
  const at = new Date().toISOString();
  db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, at);
  const insert = db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  insert.run(newId(), "claude-code", "anthropic", nodeId, newId(), at);
  insert.run(newId(), "codex", "openai", nodeId, newId(), at);

  const blocked = async (tool: string, input: Record<string, unknown>, client = "claude-code"): Promise<boolean> => {
    const result = await dispatchWithDb(db, "pre-tool-use", ADAPTERS[client]!, client, undefined, base, { session_id: "s1", tool_name: tool, tool_input: input }, {}, dataDir, config);
    if (result?.block) expect(result.block.reason).toMatch(/ctxd data is managed by the ctxd server/);
    return result?.block !== undefined;
  };
  return { base, home, mirror, blocked };
}

describe("path guard over the configured mirror folder (FS-7)", () => {
  it("blocks file and search tools from reading the mirror folder (FS-7)", async () => {
    const f = fixture();
    const file = join(f.mirror, "sample-app", "note.md");
    expect(await f.blocked("Read", { file_path: file })).toBe(true);
    expect(await f.blocked("Glob", { path: f.mirror, pattern: "**/*.md" })).toBe(true);
    expect(await f.blocked("Grep", { path: join(f.mirror, "sample-app"), pattern: "plan" })).toBe(true);
    expect(await f.blocked("Read", { file_path: join(f.base, "elsewhere", "..", "home", "notes-mirror", "note.md") })).toBe(true);
    expect(await f.blocked("Read", { file_path: "~/notes-mirror/sample-app/note.md" })).toBe(true);
    expect(await f.blocked("Edit", { file_path: file, old_string: "a", new_string: "b" })).toBe(true);
  });

  it("blocks a shell command that names the mirror folder, in either client (FS-7)", async () => {
    const f = fixture();
    for (const client of ["claude-code", "codex"]) {
      expect(await f.blocked("Bash", { command: `cat ${f.mirror}/sample-app/note.md` }, client), client).toBe(true);
      expect(await f.blocked("Bash", { command: "grep -r plan ~/notes-mirror" }, client), client).toBe(true);
    }
  });

  it("guards a mirror folder that config writes with ~ (FS-7)", async () => {
    const f = fixture(() => "~/notes-mirror");
    expect(await f.blocked("Read", { file_path: join(f.mirror, "note.md") })).toBe(true);
    expect(await f.blocked("Bash", { command: `ls ${f.mirror}` })).toBe(true);
  });

  it("follows the configured folder: a sibling, and a folder config no longer names, stay readable (FS-7)", async () => {
    const f = fixture();
    expect(await f.blocked("Read", { file_path: join(f.home, "notes-mirror-old", "note.md") })).toBe(false);

    const moved = fixture((home) => join(home, "other-mirror"));
    expect(await moved.blocked("Read", { file_path: join(moved.home, "notes-mirror", "note.md") })).toBe(false);
    expect(await moved.blocked("Read", { file_path: join(moved.home, "other-mirror", "note.md") })).toBe(true);
  });
});
