// Preloaded with `node --import` by the HK-AC-3 conformance test: writes to CTXD_TEST_HOOK_TIMING how
// long the hook process ran from the moment it started reading its hook input (src/cli/hook.ts
// readStdin, after the CLI has loaded) until the process exited, so a deadline is checked against
// the hook's own work rather than against process startup, which tsx stretches on a loaded machine.
// Writes nothing when the process never read hook input: the tsx launcher process also loads this
// preload, and it exits after the hook process, so it must not overwrite the hook's timing.
import { writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

const out = process.env.CTXD_TEST_HOOK_TIMING;
if (!out) throw new Error("hook-timing.mjs needs CTXD_TEST_HOOK_TIMING");

let started;
const setEncoding = process.stdin.setEncoding;
process.stdin.setEncoding = function (...args) {
  started ??= performance.now();
  return setEncoding.apply(this, args);
};
process.on("exit", () => {
  if (started !== undefined) writeFileSync(out, String(Math.round(performance.now() - started)));
});
