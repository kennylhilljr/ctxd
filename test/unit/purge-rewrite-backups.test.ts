import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newId } from "../../src/core/ids.js";
import { runInit } from "../../src/cli/init.js";
import { resolveHumanWriteContext } from "../../src/cli/common.js";
import { backupFilename, backupsDir, listOtherBackups } from "../../src/cli/backup.js";
import { run as runPurge } from "../../src/cli/purge.js";
import { openDatabase } from "../../src/store/db.js";
import { writeEntry } from "../../src/store/write.js";

/**
 * `ctxd purge --rewrite-backups` (SPEC 7.6.6 step 5, CH-AC-6). As in backup.test.ts, a fake `age`
 * first on PATH copies its input to its output, so a "backup" is a plain SQLite file these tests
 * can open to prove the purged content is gone, and every backup file ctxd wrote can be counted.
 */

const ORIGINAL_PATH = process.env.PATH;
const MARKER = "uniquepurgemarker";

function installFakeAge(script: string): void {
  const dir = mkdtempSync(join(tmpdir(), "ctxd-fake-age-"));
  writeFileSync(join(dir, "age"), script);
  chmodSync(join(dir, "age"), 0o755);
  process.env.PATH = `${dir}:${ORIGINAL_PATH}`;
}

const COPYING_AGE = `#!/bin/sh
set -e
dest=""
src=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) dest="$2"; shift 2;;
    -r|-i) shift 2;;
    --decrypt) shift;;
    *) src="$1"; shift;;
  esac
done
cp "$src" "$dest"
`;

beforeEach(() => {
  installFakeAge(COPYING_AGE);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.env.PATH = ORIGINAL_PATH;
  vi.restoreAllMocks();
});

interface Sandbox {
  configPath: string;
  dataDir: string;
  copyTo: string;
  ref: string;
  args: string[];
}

/** An initialized node with one entry to purge and a backup config; `features` adds lines under [features]. */
function sandbox(opts: { recipient?: string; features?: string } = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "ctxd-purge-backups-"));
  const configPath = join(root, "config.toml");
  const dataDir = join(root, "data");
  const copyTo = join(root, "copy");
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(runInit({ configPath, dataDir, name: "air", role: "home" })).toBe(0);
  const config = readFileSync(configPath, "utf8")
    .replace('age_recipient = ""', `age_recipient = "${opts.recipient ?? "age1testrecipient"}"`)
    .replace('copy_to = ""', `copy_to = "${copyTo}"`)
    .replace("[features]\n", `[features]\n${opts.features ?? ""}`);
  writeFileSync(configPath, config);

  const db = openDatabase(join(dataDir, "ctxd.db"));
  const created = writeEntry(resolveHumanWriteContext(db), {
    scope: "_me",
    kind: "note",
    title: "To erase",
    body: `${MARKER} must not survive in a backup.`,
    request_id: newId(),
  } as never);
  db.close();
  if ("held" in created) throw new Error("unexpected hold");
  const ref = created.ref;
  return { configPath, dataDir, copyTo, ref, args: [ref, "--reason", "Leaked.", "--config", configPath, "--data-dir", dataDir] };
}

/** Older backup sets, as `ctxd backup` lays them out: main file, a wrapped sealed pool file and the node key. */
function seedOldBackups(dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const day of [1, 2]) {
    const name = backupFilename(new Date(`2026-01-0${day}T00:00:00.000Z`));
    const stamp = name.slice(0, -".db.age".length);
    for (const file of [name, `${stamp}.sealed-pool-id.db.age`, `${stamp}.node-key.age`]) {
      writeFileSync(join(dir, file), `old backup holding ${MARKER}`);
      written.push(file);
    }
  }
  return written;
}

/** Whether the live database still holds the purged text in an entry or an event. */
function holdsMarker(dbPath: string): boolean {
  const db = openDatabase(dbPath);
  try {
    const like = `%${MARKER}%`;
    const row = db
      .prepare("SELECT (SELECT COUNT(*) FROM entries WHERE body LIKE ?) + (SELECT COUNT(*) FROM events WHERE payload LIKE ?) AS n")
      .get(like, like) as { n: number };
    return row.n > 0;
  } finally {
    db.close();
  }
}

describe("ctxd purge --rewrite-backups (SPEC 7.6.6 step 5)", () => {
  it("CH-AC-6: purges, makes a fresh backup without the content, and deletes every older backup, local and copy_to", () => {
    const s = sandbox();
    seedOldBackups(backupsDir(s.dataDir));
    seedOldBackups(s.copyTo);
    writeFileSync(join(s.copyTo, "unrelated.txt"), "someone else's file");

    expect(runPurge([...s.args, "--rewrite-backups", "--yes"])).toBe(0);

    const local = readdirSync(backupsDir(s.dataDir));
    const mains = local.filter((f) => f.endsWith(".db.age") && !f.includes(".sealed-"));
    expect(mains).toHaveLength(1);
    expect(local.every((f) => !f.startsWith("ctxd-2026-01-0"))).toBe(true);
    // Not in an entry, an event, a free page or an FTS5 segment: the raw bytes of the fresh backup.
    expect(readFileSync(join(backupsDir(s.dataDir), mains[0]!)).includes(MARKER)).toBe(false);
    expect(holdsMarker(join(s.dataDir, "ctxd.db"))).toBe(false);

    const copied = readdirSync(s.copyTo).sort();
    expect(copied).toEqual([mains[0]!, "unrelated.txt"].sort());
  });

  it("CH-AC-6: without --yes previews the purge and the deletion, and changes nothing", () => {
    const s = sandbox();
    const seeded = seedOldBackups(backupsDir(s.dataDir));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(runPurge([...s.args, "--rewrite-backups"])).toBe(1);

    expect(readdirSync(backupsDir(s.dataDir)).sort()).toEqual(seeded.sort());
    expect(holdsMarker(join(s.dataDir, "ctxd.db"))).toBe(true);
    expect(log.mock.calls.flat().join("\n")).toMatch(/delete the 6 existing backup file\(s\)/);
  });

  it("CH-AC-6: refuses before erasing anything when the backups flag is off", () => {
    const s = sandbox({ features: "backups = false\n" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(runPurge([...s.args, "--rewrite-backups", "--yes"])).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toMatch(/nothing was erased.*backups/);
    expect(holdsMarker(join(s.dataDir, "ctxd.db"))).toBe(true);
  });

  it("CH-AC-6: refuses before erasing anything when no age_recipient is set", () => {
    const s = sandbox({ recipient: "" });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(runPurge([...s.args, "--rewrite-backups", "--yes"])).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toMatch(/nothing was erased.*age_recipient/);
    expect(holdsMarker(join(s.dataDir, "ctxd.db"))).toBe(true);
  });

  it("CH-AC-6: keeps the older backups when the fresh backup fails", () => {
    const s = sandbox();
    const seeded = seedOldBackups(backupsDir(s.dataDir));
    installFakeAge("#!/bin/sh\nexit 1\n");
    expect(runPurge([...s.args, "--rewrite-backups", "--yes"])).toBe(1);
    expect(holdsMarker(join(s.dataDir, "ctxd.db"))).toBe(false);
    expect(readdirSync(backupsDir(s.dataDir)).filter((f) => !f.startsWith(".")).sort()).toEqual(seeded.sort());
  });

  it.runIf(process.platform === "darwin")("CH-AC-6: names every backup file it could not delete and exits 1", () => {
    const s = sandbox();
    seedOldBackups(s.copyTo);
    const locked = join(s.copyTo, backupFilename(new Date("2026-01-01T00:00:00.000Z")));
    execFileSync("chflags", ["uchg", locked]); // macOS immutable flag: unlink fails, the directory stays writable
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(runPurge([...s.args, "--rewrite-backups", "--yes"])).toBe(1);
    } finally {
      execFileSync("chflags", ["nouchg", locked]);
    }
    const text = error.mock.calls.flat().join("\n");
    expect(text).toMatch(/could not delete 1 other backup file\(s\)/);
    expect(text).toContain(locked);
    expect(readdirSync(s.copyTo).filter((f) => f.startsWith("ctxd-2026-01-0"))).toEqual([basename(locked)]);
    expect(readdirSync(backupsDir(s.dataDir)).filter((f) => f.startsWith("ctxd-2026-01-0"))).toEqual([]);
  });

  it("CH-AC-6: leaves backups alone without --rewrite-backups", () => {
    const s = sandbox();
    const seeded = seedOldBackups(backupsDir(s.dataDir));
    expect(runPurge([...s.args, "--yes"])).toBe(0);
    expect(readdirSync(backupsDir(s.dataDir)).sort()).toEqual(seeded.sort());
  });

  it("shows --rewrite-backups in its usage", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(runPurge([])).toBe(1);
    expect(error.mock.calls.flat().join("\n")).toContain("[--rewrite-backups]");
  });
});

describe("listOtherBackups", () => {
  it("lists every ctxd backup file but the kept set, companions and hour-old temp files included, and nothing else", () => {
    const dir = mkdtempSync(join(tmpdir(), "ctxd-backup-list-"));
    seedOldBackups(dir);
    writeFileSync(join(dir, "notes.txt"), "not a backup");
    writeFileSync(join(dir, ".tmp-0a1b2c.db"), "plaintext left by a killed run");
    utimesSync(join(dir, ".tmp-0a1b2c.db"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    writeFileSync(join(dir, ".tmp-d4e5f6.db"), "a backup running right now");
    writeFileSync(join(dir, "ctxd-2026-01-03T00-00-00-000Z.db.age"), "the fresh one");
    writeFileSync(join(dir, "ctxd-2027-01-01T00-00-00-000Z.db.age"), "stamped later, by a clock ahead");
    const other = listOtherBackups(dir, "ctxd-2026-01-03T00-00-00-000Z").map((p) => p.slice(dir.length + 1));
    expect(other).toHaveLength(8);
    expect(other).toContain(".tmp-0a1b2c.db");
    expect(other).not.toContain(".tmp-d4e5f6.db");
    expect(other).toContain("ctxd-2027-01-01T00-00-00-000Z.db.age");
    expect(other).not.toContain("ctxd-2026-01-03T00-00-00-000Z.db.age");
    expect(other).not.toContain("notes.txt");
    expect(listOtherBackups(join(dir, "missing"), "ctxd-2026-01-03T00-00-00-000Z")).toEqual([]);
  });
});
