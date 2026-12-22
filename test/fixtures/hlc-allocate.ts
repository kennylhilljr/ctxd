/**
 * One "process" for hlc-two-process.test.ts (#251): opens the database at argv[2], waits for the
 * start file at argv[4] so both processes begin together (printing "ready" to stderr first), then
 * allocates argv[5] hlcs for node argv[3] with a clock frozen at one millisecond, and prints them
 * as JSON.
 */
import { existsSync } from "node:fs";
import { HlcClock } from "../../src/core/hlc.js";
import { openDatabase } from "../../src/store/db.js";
import { nextEventHlc } from "../../src/store/hlc.js";

const [path, nodeId, startFile, count] = process.argv.slice(2) as [string, string, string, string];
const db = openDatabase(path, { busyTimeoutMs: 30_000 });
const clock = new HlcClock(nodeId, () => 1_700_000_000_000);
process.stderr.write("ready\n");
const deadline = Date.now() + 60_000;
while (!existsSync(startFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
const out: string[] = [];
for (let i = 0; i < Number(count); i++) out.push(nextEventHlc(db, clock));
db.close();
process.stdout.write(JSON.stringify(out));
