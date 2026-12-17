import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../../src/config/config.js";
import { run } from "../../src/cli/features.js";
import { HlcClock } from "../../src/core/hlc.js";
import { newId } from "../../src/core/ids.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";

/** `ctxd features set signed_events off` must not strand a node that has already signed (issue #128). */

let errorLines: string[] = [];
beforeEach(() => {
  errorLines = [];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errorLines.push(args.join(" "));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});
describe("ctxd features set signed_events off", () => {
  function nodeConfig(): { path: string; dataDir: string } {
    const dataDir = mkdtempSync(join(tmpdir(), "ctxd-features-node-"));
    const path = join(dataDir, "ctxd.toml");
    writeFileSync(path, stringify(configSchema.parse({ node: { name: "air", role: "home", data_dir: dataDir } })));
    return { path, dataDir };
  }

  function seedNode(dataDir: string) {
    const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
    const nodeId = newId();
    const humanId = newId();
    db.prepare("INSERT INTO nodes (node_id, name, role, created_at) VALUES (?, 'node-a', 'home', ?)").run(nodeId, new Date().toISOString());
    db.prepare("INSERT INTO clients (client_id, name, vendor, node_id, token_hash, created_at) VALUES (?, 'human', 'human', ?, ?, ?)").run(humanId, nodeId, newId(), new Date().toISOString());
    db.prepare("INSERT INTO scopes (scope_id, name, created_at) VALUES (?, 'sample-app', ?)").run(newId(), new Date().toISOString());
    return { db, nodeId, humanId };
  }

  function signedNode() {
    const cfg = nodeConfig();
    const { db, nodeId, humanId } = seedNode(cfg.dataDir);
    writeEntry(
      { db, clock: new HlcClock(nodeId), nodeId, clientId: humanId, flags: new Map([["signed_events", true]]) },
      { scope: "sample-app", kind: "note", title: "Signed", body: "Signed body", request_id: newId() },
    );
    expect(db.prepare("SELECT node_id FROM node_keys WHERE node_id = ?").get(nodeId)).toBeDefined();
    db.close();
    return cfg;
  }

  it("refuses once the local node has signed an event, without writing the config", () => {
    const { path } = signedNode();
    const before = readFileSync(path, "utf8");
    expect(run(["set", "signed_events", "off", "--config", path])).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(errorLines.some((l) => l.includes("cannot turn signed_events off"))).toBe(true);
  });

  it("allows it on a node that has never signed", () => {
    const { path, dataDir } = nodeConfig();
    seedNode(dataDir).db.close();
    expect(run(["set", "signed_events", "off", "--config", path])).toBe(0);
    const written = parse(readFileSync(path, "utf8")) as { features?: Record<string, boolean> };
    expect(written.features?.signed_events).toBe(false);
  });

  it("is not blocked by a pinned peer key", () => {
    const { path, dataDir } = nodeConfig();
    const { db } = seedNode(dataDir);
    db.prepare("INSERT INTO node_keys (node_id, public_key, first_seen_at, first_signed_seq) VALUES ('peer-node', 'key-1', ?, 0)").run(new Date().toISOString());
    db.close();
    expect(run(["set", "signed_events", "off", "--config", path])).toBe(0);
  });

  it("allows it when there is no database yet", () => {
    const { path } = nodeConfig();
    expect(run(["set", "signed_events", "off", "--config", path])).toBe(0);
  });

  it("still allows turning signed_events on after signing", () => {
    const { path } = signedNode();
    expect(run(["set", "signed_events", "on", "--config", path])).toBe(0);
  });
});
