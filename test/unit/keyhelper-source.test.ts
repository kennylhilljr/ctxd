import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SealedPoolStore } from "../../src/sealed/store.js";

/**
 * Source checks for native/ctxd-keyhelper/main.swift (issue 143). The helper is compiled and signed
 * on the owner's Mac, so CI checks the store action's shape and runs its pool id regex here.
 */

const source = readFileSync(join(import.meta.dirname, "..", "..", "native", "ctxd-keyhelper", "main.swift"), "utf8");

describe("ctxd-keyhelper source (issue 143)", () => {
  it("has a store action that reads the key from stdin, never argv", () => {
    expect(source).toContain('case "store":');
    expect(source).toContain("FileHandle.standardInput");
    expect(source).toContain("CommandLine.arguments.count == 3");
  });

  it("stores with the same user-presence access control as create", () => {
    const store = source.slice(source.indexOf('case "store":'), source.indexOf("default:"));
    expect(store).toContain("userPresenceAccess()");
    expect(store).toContain("kSecAttrAccessControl");
  });

  // PA-AC-13: a stored key must always carry user-presence access control, so a pre-existing item is
  // replaced by a fresh add rather than updated in place (access control is add-only).
  it("store replaces a duplicate with a fresh add and never updates in place (PA-AC-13)", () => {
    const store = source.slice(source.indexOf('case "store":'), source.indexOf("default:"));
    expect(store).toContain("errSecDuplicateItem");
    expect(store).toContain("SecItemDelete(base");
    expect(store.match(/SecItemAdd\(query/g)?.length).toBe(2);
    expect(store).not.toContain("SecItemUpdate");
  });

  // PA-AC-13: the W9 rekey staging id must pass the pool id check.
  it("accepts pool ids and the rekey staging id, and nothing else with a dot or slash", () => {
    const literal = /range\(of: "((?:[^"\\]|\\.)*)"/.exec(source)?.[1];
    expect(literal).toBeDefined();
    const re = new RegExp(literal!.replace(/\\\\/g, "\\"));
    for (const id of ["pool-dev", "01JABCDEF_x-y", SealedPoolStore.stagingKeyId("pool-dev")]) expect(re.test(id)).toBe(true);
    for (const id of ["pool-dev.other", "../pool-dev", "pool-dev.rekey-pending.rekey-pending", "pool/dev", ""]) expect(re.test(id)).toBe(false);
  });
});
