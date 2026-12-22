/**
 * `npm run bench:signals` (#270): applies a large history into a fresh receiver twice, once with a
 * signals refresh per event (standalone apply) and once through the real pull loop, which
 * refreshes each touched scope once per page. Prints both timings and fails if the receivers'
 * signals differ or disagree with a from-scratch recompute. Sizes: --entries N --events N --page N.
 */
import { runSignalsBench } from "../src/bench/signalsBench.js";

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  const value = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`--${name} must be a positive integer`);
  return value;
}

async function main(): Promise<void> {
  const entries = arg("entries", 2000);
  const events = arg("events", 10_000);
  const pageSize = arg("page", 500);
  console.log(`Building a history of about ${events} events over ${entries} entries in one scope (not timed)...`);
  const r = await runSignalsBench({ entries, events, pageSize });
  const rate = (ms: number) => Math.round(r.events / (ms / 1000));
  console.log(`\nfixture: ${r.entries} entries, ${r.events} events, ${r.pages} pages of up to ${r.pageSize}, ${r.signals} signal rows`);
  console.log(`per-event refresh (standalone apply): ${r.perEventMs.toFixed(0)} ms, ${rate(r.perEventMs)} events/s`);
  console.log(`per-page refresh (pullFromPeer):      ${r.batchedMs.toFixed(0)} ms, ${rate(r.batchedMs)} events/s`);
  console.log(`speedup: ${(r.perEventMs / r.batchedMs).toFixed(1)}x (the pull path also parses JSON and checks peer binding per event)`);
  console.log(`signals identical and equal to a full recompute: ${r.converged ? "yes" : "NO"}`);
  if (!r.converged) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
