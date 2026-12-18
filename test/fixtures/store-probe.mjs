// Preloaded with `node --import` by the hook conformance tests (HK-AC-3, HK-AC-7, TS-AC-9, FF-AC-1):
// appends a line to CTXD_TEST_STORE_PROBE whenever the process uses a SQLite database (any pragma,
// prepare or exec call, which opening ctxd's store always makes), so a test can assert that a hook
// made no ctxd call at all, whichever event it was and whatever its handler would have done.
// `ctxd hook` reaches ctxd only through its store (src/cli/hook.ts).
import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";

const log = process.env.CTXD_TEST_STORE_PROBE;
if (!log) throw new Error("store-probe.mjs needs CTXD_TEST_STORE_PROBE");

// The same class object an ESM `import Database from "better-sqlite3"` later receives.
const Database = createRequire(new URL("../../package.json", import.meta.url))("better-sqlite3");
for (const method of ["pragma", "prepare", "exec"]) {
  const original = Database.prototype[method];
  Database.prototype[method] = function (...args) {
    appendFileSync(log, `${process.pid} ${method} ${this.name}\n`);
    return original.apply(this, args);
  };
}
