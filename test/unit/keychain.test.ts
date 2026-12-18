import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { interactiveCommand, KeychainValueError, readSecret, securityInvocation, storeSecret, type KeychainOptions } from "../../src/access/keychain.js";

/**
 * A secret written to the keychain goes to `security -i` on stdin, never on the command line,
 * where `ps` shows it to every process of the same user (#137).
 */

// The real security(1) is never run: execFileSync is replaced, so the wiring around it is checked
// without touching any keychain.
vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => vi.mocked(execFileSync).mockReset());

const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function recordingKeychain(): { opts: KeychainOptions; calls: { args: string[]; secret?: string }[]; store: Map<string, string> } {
  const store = new Map<string, string>();
  const calls: { args: string[]; secret?: string }[] = [];
  const exec = (args: readonly string[], secret?: string): string => {
    calls.push({ args: [...args], secret });
    const key = `${args[args.indexOf("-s") + 1]}/${args[args.indexOf("-a") + 1]}`;
    if (args[0] === "add-generic-password") { store.set(key, secret as string); return ""; }
    const value = store.get(key);
    if (value === undefined) throw new Error("not found");
    return `${value}\n`;
  };
  return { opts: { exec }, calls, store };
}

describe("storing a keychain secret (#137)", () => {
  it("never puts the secret in the security arguments (regression)", () => {
    const k = recordingKeychain();
    storeSecret("ctxd", "peer-outgoing/p1/x", SECRET, k.opts);
    const add = k.calls.find((c) => c.args[0] === "add-generic-password")!;
    expect(add.secret).toBe(SECRET);
    expect(add.args).not.toContain("-w");
    for (const call of k.calls) expect(call.args.join(" ")).not.toContain(SECRET);
    expect(readSecret("ctxd", "peer-outgoing/p1/x", k.opts)).toBe(SECRET);
  });

  it("fails when the keychain does not hold the secret afterwards, since security -i can exit 0 on failure", () => {
    const opts: KeychainOptions = { exec: (args) => { if (args[0] === "find-generic-password") throw new Error("not found"); return ""; } };
    expect(() => storeSecret("ctxd", "a", SECRET, opts)).toThrow(KeychainValueError);
  });

  it("refuses a value the interactive command line cannot carry", () => {
    // Validation happens where the real security(1) command line is built, so a newline can never
    // end the command early and leave the rest to run as a second one.
    for (const bad of ["line\nbreak", "cr\rhere", "nul\0byte", "del\x7f"]) {
      expect(() => interactiveCommand(["add-generic-password", "-a", "a", "-s", "ctxd"], bad)).toThrow(/control characters/);
      expect(() => interactiveCommand(["add-generic-password", "-a", bad, "-s", "ctxd"], SECRET)).toThrow(/control characters/);
    }
    expect(() => interactiveCommand(["add-generic-password", "-a", "a", "-s", "ctxd"], "x".repeat(4000))).toThrow(/too long/);
    // The limit counts bytes, since security(1) buffers bytes: 1000 three-byte characters are too long.
    expect(() => interactiveCommand(["add-generic-password", "-a", "\u20ac".repeat(1000), "-s", "ctxd"], SECRET)).toThrow(/too long/);
  });

  it("accepts a non-ASCII account, such as a persona for a client with a non-ASCII name", () => {
    expect(interactiveCommand(["add-generic-password", "-a", "caf\u00e9/pool-dev", "-s", "ctxd"], SECRET)).toContain(`"caf\u00e9/pool-dev"`);
  });

  it("builds one quoted command line, escaping quotes and backslashes, ending in a newline", () => {
    expect(interactiveCommand(["add-generic-password", "-a", "acct", "-s", "ctxd", "-U"], `a "b" \\c $d 'e'`)).toBe(
      `"add-generic-password" "-a" "acct" "-s" "ctxd" "-U" "-w" "a \\"b\\" \\\\c $d 'e'"\n`,
    );
    expect(interactiveCommand(["add-generic-password"], SECRET).split("\n")).toHaveLength(2);
  });

  it("runs security -i with the secret only on stdin, and other calls with their arguments and empty stdin", () => {
    const add = securityInvocation(["add-generic-password", "-a", "acct", "-s", "ctxd", "-U"], SECRET);
    expect(add.argv).toEqual(["-i"]);
    expect(add.input).toBe(interactiveCommand(["add-generic-password", "-a", "acct", "-s", "ctxd", "-U"], SECRET));
    expect(securityInvocation(["find-generic-password", "-a", "acct", "-s", "ctxd", "-w"])).toEqual({ argv: ["find-generic-password", "-a", "acct", "-s", "ctxd", "-w"], input: "" });
  });

  it("hands security(1) the secret on stdin and never in its arguments, end to end (regression)", () => {
    const stored = new Map<string, string>();
    vi.mocked(execFileSync).mockImplementation(((file: string, argv: readonly string[], options: { input?: string }) => {
      expect(file).toBe("/usr/bin/security");
      if (argv[0] === "-i") {
        expect(options.input).toContain(SECRET);
        stored.set("item", SECRET);
        return "";
      }
      expect(argv[0]).toBe("find-generic-password");
      return `${stored.get("item")}\n`;
    }) as unknown as typeof execFileSync);
    storeSecret("ctxd", "peer-outgoing/p1/x", SECRET);
    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls.map((c) => c[1])).toEqual([["-i"], ["find-generic-password", "-a", "peer-outgoing/p1/x", "-s", "ctxd", "-w"]]);
    for (const call of calls) expect(JSON.stringify(call[1])).not.toContain(SECRET);
  });
});
