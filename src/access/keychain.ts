import { execFileSync } from "node:child_process";

/**
 * Persona token secrets live only in the macOS Keychain (SPEC v6 section 8.4), never on disk,
 * in the database, or in process environment/logs. No Keychain library is pinned in
 * package.json, so this shells out to the system `security` binary (flagged for SPEC-v7)
 * rather than adding a native dependency for M1.
 */

export interface KeychainOptions {
  /**
   * Injected in tests so they never touch the real keychain. A secret being stored arrives as
   * `secret`, never inside `args`: it is the value of the `-w` option that `args` leaves out.
   */
  exec?: (args: readonly string[], secret?: string) => string;
}

/** A secret, account or service the keychain command line cannot carry; the message never contains the value. */
export class KeychainValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainValueError";
  }
}

// security(1) reads interactive commands into a fixed buffer of about 4 KiB and runs whatever
// spills past it as a further command, so the whole line stays well under that.
const MAX_INTERACTIVE_LINE = 3000;

function quoteInteractive(value: string): string {
  // A newline or NUL would end the command early; security(1) copies any other quoted byte,
  // UTF-8 included (client names in persona accounts need not be ASCII).
  if (/[\x00-\x1f\x7f]/.test(value)) throw new KeychainValueError("keychain values must not contain control characters");
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
}

/**
 * The single `security -i` command line that runs `args` with `-w <secret>`. It is written to the
 * child's stdin, so the secret never appears in its process arguments (#137), where `ps` would show
 * it to any other process of the same user.
 */
export function interactiveCommand(args: readonly string[], secret: string): string {
  const line = `${[...args, "-w", secret].map(quoteInteractive).join(" ")}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_INTERACTIVE_LINE) throw new KeychainValueError("keychain value too long");
  return line;
}

/**
 * Test seam for tests that drive real `ctxd` subprocesses and so cannot inject `exec`: a preload
 * module (test/fixtures/test-keychain.mjs, loaded with `node --import`) installs this global. Only
 * code already running inside the process can set it, so it adds no way to redirect secrets.
 */
const TEST_EXEC = Symbol.for("ctxd.testKeychainExec");

function runSecurity(args: readonly string[], secret?: string): string {
  const testExec = (globalThis as Record<symbol, unknown>)[TEST_EXEC];
  if (typeof testExec === "function") return (testExec as (a: readonly string[], s?: string) => string)(args, secret);
  const { argv, input } = securityInvocation(args, secret);
  // stderr is suppressed: a "not found" result is an expected, already-handled outcome (readSecret
  // and deleteSecret both catch it), and letting the system security(1) binary print its own
  // diagnostic straight to this process's stderr would look like an unhandled error to the user.
  return execFileSync("/usr/bin/security", argv, { encoding: "utf8", input, stdio: ["pipe", "pipe", "ignore"] });
}

/**
 * The arguments and stdin for one security(1) call. A secret goes only into stdin, as an
 * interactive (`-i`) command: interactive mode reads stdin even when a terminal is attached,
 * whereas `-w` with no value would prompt on /dev/tty instead.
 */
export function securityInvocation(args: readonly string[], secret?: string): { argv: string[]; input: string } {
  return secret === undefined ? { argv: [...args], input: "" } : { argv: ["-i"], input: interactiveCommand(args, secret) };
}

export function storeSecret(service: string, account: string, secret: string, opts: KeychainOptions = {}): void {
  const exec = opts.exec ?? runSecurity;
  exec(["add-generic-password", "-a", account, "-s", service, "-U"], secret);
  // `security -i` can exit 0 when the command it ran failed, so read the value back: a secret the
  // keychain did not take must fail here, never look stored.
  if (readSecret(service, account, opts) !== secret) throw new KeychainValueError("keychain did not store the secret");
}

export function readSecret(service: string, account: string, opts: KeychainOptions = {}): string | null {
  const exec = opts.exec ?? runSecurity;
  try {
    return exec(["find-generic-password", "-a", account, "-s", service, "-w"]).replace(/\n$/, "");
  } catch {
    return null;
  }
}

export function deleteSecret(service: string, account: string, opts: KeychainOptions = {}): void {
  const exec = opts.exec ?? runSecurity;
  try {
    exec(["delete-generic-password", "-a", account, "-s", service]);
  } catch {
    // Already absent; deletion is idempotent.
  }
}
