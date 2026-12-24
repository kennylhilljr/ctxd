import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../src/store/db.js";
import { configSchema } from "../../src/config/config.js";
import { formatStatusDetail, gatherStatus, offFlags } from "../../src/cli/status.js";
import { checkClientSandboxes, checkFeatureFlags, isDoctorFailure, runDoctor } from "../../src/cli/doctor.js";

/** FF-5 (status and doctor show disabled flags) and TS-17 (doctor recommends client sandboxes). */

function scratch(): { home: string; dataDir: string; configDir: string; configPath: string } {
  const home = mkdtempSync(join(tmpdir(), "ctxd-flags-visible-"));
  const dataDir = join(home, "data", "ctxd");
  const configDir = join(home, ".config", "ctxd");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return { home, dataDir, configDir, configPath: join(configDir, "config.toml") };
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

const config = (features: Record<string, boolean> = {}) => configSchema.parse({ node: { name: "n", role: "home" }, features });

afterEach(() => vi.unstubAllEnvs());

describe("FF-5: disabled flags are visible", () => {
  it("FF-5: separates flags off by default, turned off by the owner, and off with a parent", () => {
    const off = offFlags(config({ backups: false, "sync.serve": true }), { CTXD_FEATURE_METERING: "0" });
    expect(off.byDefault).toContain("sync");
    expect(off.byDefault).toContain("hooks.prompt_search");
    expect(off.byOwner).toEqual(["metering", "backups"]);
    expect(off.byParent).toContain("sync.serve");
    expect(off.byParent).toContain("backups.copy");
    expect(off.byDefault).not.toContain("hooks");
  });

  it("FF-5: a flag the owner switched on is not listed", () => {
    const off = offFlags(config({ sync: true }), {});
    expect([...off.byDefault, ...off.byOwner, ...off.byParent]).not.toContain("sync");
  });

  it("FF-5: status prints the names of flags that are off", async () => {
    const { dataDir } = scratch();
    const db = openDatabase(join(dataDir, "ctxd.db"), { create: true });
    const fetchImpl = (async () => new Response("ok")) as typeof fetch;
    const detail = formatStatusDetail(await gatherStatus(db, config({ statusline: false }), { cwd: "/tmp/x", fetchImpl }));
    expect(detail).toMatch(/^flags off by default: .*\bmirror\b/m);
    expect(detail).toMatch(/^flags turned off by owner: statusline$/m);
    db.close();
  });

  it("FF-5: doctor reports off flags as information, never a failure", () => {
    const check = checkFeatureFlags(config({ hooks: false }), {});
    expect(check.ok).toBe(true);
    expect(check.detail).toContain("turned off by owner: hooks");
    expect(check.detail).toMatch(/off by default: .*mirror/);
    expect(check.detail).toContain("hooks.nudge");
  });
});

describe("TS-17: doctor recommends client sandboxes", () => {
  const claude = (home: string) => join(home, ".claude", "settings.json");
  const codex = (home: string) => join(home, ".codex", "config.toml");

  it("TS-17: says nothing about a client that is not installed", () => {
    const s = scratch();
    expect(checkClientSandboxes(s.home, [s.dataDir, s.configDir])).toEqual([]);
  });

  it("TS-17: prints the recommendation as a warning and leaves client config alone", () => {
    const s = scratch();
    write(claude(s.home), "{}");
    write(codex(s.home), 'sandbox_mode = "workspace-write"\n');
    const checks = checkClientSandboxes(s.home, [s.dataDir, s.configDir]);
    expect(checks.map((c) => c.name)).toEqual(["claude-code sandbox", "codex sandbox"]);
    for (const check of checks) {
      expect(check.ok).toBe(false);
      expect(isDoctorFailure(check)).toBe(false);
      expect(check.detail).toContain(s.dataDir);
      expect(check.detail).toContain(s.configDir);
      expect(check.detail).toContain("deploy/clients/sandbox.md");
    }
    expect(readFileSync(claude(s.home), "utf8")).toBe("{}");
    expect(readFileSync(codex(s.home), "utf8")).toBe('sandbox_mode = "workspace-write"\n');
  });

  it("TS-17: passes when both clients deny reading both directories", () => {
    const s = scratch();
    write(claude(s.home), JSON.stringify({ sandbox: { enabled: true, filesystem: { denyRead: ["~/data/ctxd", "~/.config/ctxd/**"] } } }));
    write(
      codex(s.home),
      'default_permissions = "guard"\n[permissions.base.filesystem]\n"~/data" = "deny"\n[permissions.guard]\nextends = "base"\n[permissions.guard.filesystem]\n"~/.config/ctxd" = "deny"\n',
    );
    expect(checkClientSandboxes(s.home, [s.dataDir, s.configDir]).map((c) => c.ok)).toEqual([true, true]);
  });

  it.each([
    ["the sandbox is off", { enabled: false, filesystem: { denyRead: ["~/"] } }],
    ["only one directory is denied", { enabled: true, filesystem: { denyRead: ["~/data/ctxd"] } }],
    ["allowRead reopens a directory", { enabled: true, filesystem: { denyRead: ["~/"], allowRead: ["~/data"] } }],
  ])("TS-17: claude-code warns when %s", (_case, sandbox) => {
    const s = scratch();
    write(claude(s.home), JSON.stringify({ sandbox }));
    expect(checkClientSandboxes(s.home, [s.dataDir, s.configDir])[0]!.ok).toBe(false);
  });

  it.each([
    ["sandbox_mode overrides the profile", 'sandbox_mode = "workspace-write"\ndefault_permissions = "g"\n[permissions.g.filesystem]\n"~/" = "deny"\n'],
    ["a narrower entry reopens a directory", 'default_permissions = "g"\n[permissions.g.filesystem]\n"~/" = "deny"\n"~/data/ctxd" = "read"\n'],
    ["the profile is not the default", '[permissions.g.filesystem]\n"~/" = "deny"\n'],
  ])("TS-17: codex warns when %s", (_case, toml) => {
    const s = scratch();
    write(codex(s.home), toml);
    expect(checkClientSandboxes(s.home, [s.dataDir, s.configDir])[0]!.ok).toBe(false);
  });

  it.each(["not json {", "null"])("TS-17: unreadable settings (%s) still give the recommendation", (content) => {
    const s = scratch();
    write(claude(s.home), content);
    const [check] = checkClientSandboxes(s.home, [s.dataDir, s.configDir]);
    expect(check!.warning).toBe(true);
    expect(check!.ok).toBe(false);
    expect(check!.detail).toContain("deploy/clients/sandbox.md");
  });

  it("TS-17, FF-5: runDoctor includes the flags and sandbox checks without adding a failure", async () => {
    const s = scratch();
    mkdirSync(join(s.home, ".claude"));
    const db = openDatabase(join(s.dataDir, "ctxd.db"), { create: true });
    const checks = await runDoctor(db, config(), { configPath: s.configPath, dataDir: s.dataDir, home: s.home });
    const added = checks.filter((c) => c.name === "feature flags" || c.name.endsWith(" sandbox"));
    expect(added.map((c) => c.name)).toEqual(["claude-code sandbox", "feature flags"]);
    expect(added.filter(isDoctorFailure)).toEqual([]);
    expect(existsSync(claude(s.home))).toBe(false);
    db.close();
  });
});
