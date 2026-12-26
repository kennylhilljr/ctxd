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

  it("FF-5: a default-off flag the owner set to false, in either layer, is turned off by the owner", () => {
    const fromEnv = offFlags(config({ sync: true }), { CTXD_FEATURE_SYNC: "0" });
    expect(fromEnv.byOwner).toEqual(["sync"]);
    expect(fromEnv.byDefault).not.toContain("sync");
    const fromConfig = offFlags(config({ mirror: false }), {});
    expect(fromConfig.byOwner).toEqual(["mirror"]);
    expect(fromConfig.byDefault).not.toContain("mirror");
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

  const detailFor = (client: "claude" | "codex", content: string) => {
    const s = scratch();
    write(client === "claude" ? claude(s.home) : codex(s.home), content);
    return { s, check: checkClientSandboxes(s.home, [s.dataDir, s.configDir])[0]! };
  };

  it.each([
    ["{}", "sandbox.enabled is not set"],
    ['{"sandbox":{"enabled":false}}', "sandbox.enabled is false"],
    ['{"sandbox":{"enabled":true}}', "sandbox.enabled is true"],
  ])("TS-17: doctor reports the claude-code setting it read (%s)", (content, setting) => {
    expect(detailFor("claude", content).check.detail).toContain(setting);
  });

  it("TS-17: doctor names the missing or reopened directory and no other client setting", () => {
    const partial = detailFor("claude", JSON.stringify({ env: { NOTE: "unrelated-value" }, sandbox: { enabled: true, filesystem: { denyRead: ["~/data/ctxd", "~/unrelated-path"] } } }));
    expect(partial.check.detail).toContain(`denyRead does not cover ${partial.s.configDir};`);
    expect(partial.check.detail).not.toContain("unrelated");
    const reopened = detailFor("claude", JSON.stringify({ sandbox: { enabled: true, filesystem: { denyRead: ["~/"], allowRead: ["~/data"] } } }));
    expect(reopened.check.detail).toContain(`allowRead reopens ${reopened.s.dataDir};`);
  });

  it.each([
    ['sandbox_mode = "workspace-write"\n', 'sandbox_mode is "workspace-write"'],
    ['sandbox_mode = "danger-full-access"\n', 'sandbox_mode is "danger-full-access"'],
    ["", "default_permissions is not set"],
    ['default_permissions = "g"\n[permissions.g]\nextends = ":workspace"\n', 'default_permissions is "g"; its deny entries do not cover'],
  ])("TS-17: doctor reports the codex setting it read (%s)", (toml, setting) => {
    expect(detailFor("codex", toml).check.detail).toContain(setting);
  });

  it.each([
    ["extends itself", '[permissions.g]\nextends = "g"\n', "circular"],
    ["extends in a loop", '[permissions.g]\nextends = "h"\n[permissions.h]\nextends = "g"\n', "circular"],
    ["extends a missing profile", '[permissions.g]\nextends = "absent"\n', "undefined"],
  ])("TS-17: codex warns when the profile %s, even with a deny that covers everything", (_case, profiles, problem) => {
    const { check } = detailFor("codex", `default_permissions = "g"\n${profiles}[permissions.g.filesystem]\n"~/" = "deny"\n`);
    expect(check.ok).toBe(false);
    expect(check.warning).toBe(true);
    expect(check.detail).toContain(problem);
  });

  it.each([
    ["a misspelled built-in parent", "g", '[permissions.g]\nextends = ":workspce"\n', 'profile ":workspce" is not a supported built-in'],
    ["a built-in that cannot be a parent", "g", '[permissions.g]\nextends = ":danger-full-access"\n', "is not a supported built-in"],
    ["a table under a reserved name", ":workspace", "", "reserved"],
  ])("TS-17: codex warns on %s, even with a deny that covers everything", (_case, selected, profiles, problem) => {
    const { check } = detailFor("codex", `default_permissions = "${selected}"\n${profiles}[permissions."${selected}".filesystem]\n"~/" = "deny"\n`);
    expect(check.ok).toBe(false);
    expect(check.warning).toBe(true);
    expect(check.detail).toContain(problem);
  });

  it("TS-17: codex names a misspelled built-in default as unsupported", () => {
    const { check } = detailFor("codex", 'default_permissions = ":workspce"\n');
    expect(check.ok).toBe(false);
    expect(check.detail).toContain('profile ":workspce" is not a supported built-in');
  });

  it.each([":workspace", ":read-only"])("TS-17: codex accepts a profile that extends %s", (parent) => {
    const { check } = detailFor("codex", `default_permissions = "g"\n[permissions.g]\nextends = "${parent}"\n[permissions.g.filesystem]\n"~/" = "deny"\n`);
    expect(check.ok).toBe(true);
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
