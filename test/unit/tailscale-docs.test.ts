import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * deploy/tailscale.md's hub migration section pointed at a manual config edit and said
 * `ctxd node adopt` was not built yet, and its add-peer example predated key-bound pairing (#163).
 */

const root = join(import.meta.dirname, "..", "..");
const path = "deploy/tailscale.md";
const doc = readFileSync(join(root, path), "utf8");
const flat = doc.replace(/\s+/g, " ");
const migration = doc.slice(doc.indexOf("## Migrating to a new hub"));

describe("deploy/tailscale.md hub migration (#163)", () => {
  it("points at the hub migration runbook, and the link resolves", () => {
    const link = migration.match(/\]\(([^)]*hub-migration-v\d+\.md)\)/);
    expect(link).not.toBeNull();
    expect(existsSync(join(root, dirname(path), link![1]!))).toBe(true);
    expect(migration).toContain("ctxd node adopt");
  });

  it("drops the obsolete manual procedure", () => {
    expect(flat).not.toContain("not built yet");
    expect(flat).not.toContain("the only supported path today");
    expect(migration).not.toMatch(/^\d+\. /m);
    expect(migration).not.toMatch(/ctxd node revoke/);
  });

  it("shows the key-bound add-peer form", () => {
    const pairing = migration.split("\n").find((line) => line.startsWith("ctxd node add-peer") && line.includes("--node-id"));
    expect(pairing).toBeDefined();
    for (const flag of ["--role", "--node-id", "--public-key"]) expect(pairing).toContain(flag);
    expect(migration).toContain("ctxd node identity");
  });

  it("keeps the hub checklist", () => {
    for (const item of ["Prevent sleep on power", "Restart automatically after a power failure", "FileVault on", "Battery charge limiting"]) {
      expect(doc).toContain(item);
    }
  });
});
