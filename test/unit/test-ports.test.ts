import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #350: a test that starts a listener on a fixed loopback port collides with a second full suite on
 * the same host, or answers its probes. In-process listeners use port 0 and read back `server.port`;
 * subprocesses take ports from `freePorts` in test/conformance/processes.ts.
 */

const TEST_ROOT = join(import.meta.dirname, "..");

// Still on fixed ports, fixed in its own open change. The last test fails once the file is clean, so the entry goes with it.
const PENDING: Record<string, string> = {
  "conformance/sync-flag-reenable.test.ts": "#335",
};

const FIXED_PORT_PATTERNS: [string, RegExp][] = [
  ["a PORT constant set from a numeric literal", /\b(?:[A-Z]+_)*PORT(?:_[A-Z]+)*\s*=[^=][^;]*\b[1-9]\d{2,}\b/],
  ["a port variable set to a numeric literal", /\b[a-z]\w*Port\b\s*=\s*[1-9]\d{2,}\b|\bport\s*=\s*[1-9]\d{2,}\b/],
  [".listen() on a numeric port other than 0", /\.listen\(\s*[1-9]\d*\s*[,)]/],
  ["a started listener with a literal port other than 0", /\bstart(?:Sync)?Server\(\{[^}]*\blisten:\s*["'`][^"'`$]*:[1-9]\d*["'`]/],
];

const fixedPortLines = (source: string): string[] => source.split("\n").filter((line) => FIXED_PORT_PATTERNS.some(([, pattern]) => pattern.test(line)));

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : testFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

describe("tests never bind a fixed loopback port (#350)", () => {
  it("finds no fixed listener port in any test file", () => {
    const found: string[] = [];
    for (const file of testFiles(TEST_ROOT)) {
      const name = relative(TEST_ROOT, file).split("\\").join("/");
      if (name === "unit/test-ports.test.ts" || name in PENDING) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        for (const [what, pattern] of FIXED_PORT_PATTERNS) if (pattern.test(line)) found.push(`${name}:${i + 1}: ${what}: ${line.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });

  it("each pattern catches the forms it is meant to", () => {
    const hits = (line: string) => FIXED_PORT_PATTERNS.some(([, pattern]) => pattern.test(line));
    expect(hits("const MCP_PORT = 18437;")).toBe(true);
    expect(hits("const PORT = 18420;")).toBe(true);
    expect(hits("const PORT_A = 18420;")).toBe(true);
    expect(hits("let port = 18420;")).toBe(true);
    expect(hits("const syncPort = 18412;")).toBe(true);
    expect(hits("const REPORT_LIMIT = 500;")).toBe(false);
    expect(hits("syncPort = server.port;")).toBe(false);
    expect(hits("    const SYNC_PORT = provider.name === \"test\" ? 18441 : 18442;")).toBe(true);
    expect(hits("server.listen(7411, \"127.0.0.1\", resolve);")).toBe(true);
    expect(hits("startServer({ db, nodeId, listen: \"127.0.0.1:18420\" })")).toBe(true);
    expect(hits("server.listen(0, \"127.0.0.1\", resolve);")).toBe(false);
    expect(hits("startServer({ db, nodeId, listen: \"127.0.0.1:0\" })")).toBe(false);
    expect(hits("startServer({ db, nodeId, listen: `127.0.0.1:${port}` })")).toBe(false);
    expect(hits("expect(() => assertLoopback(\"127.0.0.1:7411\")).not.toThrow();")).toBe(false);
    // A config value that is parsed or printed, never bound, is fine.
    expect(hits("configSchema.parse({ mcp: { listen: \"127.0.0.1:7411\" } });")).toBe(false);
  });

  it("every pending file still has a fixed port, so a stale exemption cannot hide a new one", () => {
    for (const [name, issue] of Object.entries(PENDING)) expect(fixedPortLines(readFileSync(join(TEST_ROOT, name), "utf8")), `${name} is clean: drop its PENDING entry (${issue})`).not.toEqual([]);
  });
});
