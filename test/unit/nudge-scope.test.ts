import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { HookContext } from "../../src/cli/hook.js";
import { run } from "../../src/cli/hook.js";
import { loadConfig, type CtxdConfig } from "../../src/config/config.js";
import { CLAUDE_CODE_ADAPTER } from "../../src/hooks/adapters.js";
import { resolveNudgeConfig } from "../../src/hooks/nudge.js";
import { stopHandler } from "../../src/hooks/writeMoments.js";
import { openDatabase } from "../../src/store/db.js";

/** FR-8: the Stop-hook nudge rules are configurable per scope (`[nudge.scopes.<name>]`). */

const NODE = `[node]\nname = "test-node"\nrole = "home"\n`;

function configFile(toml: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "ctxd-nudge-scope-")), "config.toml");
  writeFileSync(path, NODE + toml);
  return path;
}

const config = (toml: string): CtxdConfig => loadConfig(configFile(toml));

const freshDataDir = (): string => mkdtempSync(join(tmpdir(), "ctxd-nudge-scope-data-"));

/** One Stop, in a fresh session unless `dataDir` is reused, outside git, so only the turns threshold and completion markers can trigger. */
async function stop(cfg: CtxdConfig, scope: string | null, flags?: Map<string, boolean>, message = "done", dataDir = freshDataDir()) {
  const ctx: HookContext = {
    db: openDatabase(join(dataDir, "ctxd.db"), { create: true }),
    nodeId: "n",
    clientId: "c",
    clientName: "claude-code",
    adapter: CLAUDE_CODE_ADAPTER,
    event: "stop",
    sessionRef: "claude-code:s1",
    scope,
    scopeNotice: null,
    input: { cwd: dataDir, last_assistant_message: message },
    dataDir,
    config: cfg,
    flags,
  };
  try {
    return await stopHandler(ctx);
  } finally {
    ctx.db.close();
  }
}

describe("per-scope nudge settings (FR-8)", () => {
  it("FR-8: a scope override applies to that scope only", async () => {
    const cfg = config(`[nudge.scopes.sample-app]\ncompletion_markers = ["shipped"]\n`);
    expect((await stop(cfg, "sample-app", undefined, "shipped"))?.block?.reason).toContain('scope "sample-app"');
    expect(await stop(cfg, "sample-app", undefined, "done")).toBeUndefined();
    expect(await stop(cfg, "notes", undefined, "shipped")).toBeUndefined();
    const turns = config(`[nudge.scopes.sample-app]\nturns_threshold = 1\n`);
    expect((await stop(turns, "sample-app", undefined, "still working"))?.block).toBeDefined();
    expect(await stop(turns, "notes", undefined, "still working")).toBeUndefined();
  });

  it("FR-8: an absent key falls back to the global value", () => {
    const cfg = config(`[nudge]\nmin_minutes_between = 45\nturns_threshold = 7\n[nudge.scopes.sample-app]\nturns_threshold = 3\n`);
    expect(resolveNudgeConfig(cfg.nudge, "sample-app")).toEqual({
      enabled: true,
      minMinutesBetween: 45,
      turnsThreshold: 3,
      completionMarkers: ["done", "implemented", "merged", "complete"],
    });
  });

  it("FR-8: quoted scope names work", () => {
    const cfg = config(`[nudge.scopes."team.sample app"]\nturns_threshold = 3\n`);
    expect(resolveNudgeConfig(cfg.nudge, "team.sample app").turnsThreshold).toBe(3);
  });

  it("FR-8: a scope can turn its nudge off while others keep it", async () => {
    const cfg = config(`[nudge.scopes.sample-app]\nenabled = false\n`);
    expect(await stop(cfg, "sample-app")).toBeUndefined();
    expect((await stop(cfg, "notes"))?.block).toBeDefined();
  });

  it("FR-8: the global enabled key and the hooks.nudge flag switch every scope off", async () => {
    expect(await stop(config(`[nudge]\nenabled = false\n[nudge.scopes.sample-app]\nenabled = true\n`), "sample-app")).toBeUndefined();
    const cfg = config(`[nudge.scopes.sample-app]\nenabled = true\n`);
    expect(await stop(cfg, "sample-app", new Map([["hooks.nudge", false]]))).toBeUndefined();
  });

  it("FR-8: a session without a scope gets the global values and is never nudged", async () => {
    const cfg = config(`[nudge]\nturns_threshold = 7\n[nudge.scopes.sample-app]\nturns_threshold = 3\n`);
    expect(resolveNudgeConfig(cfg.nudge, null).turnsThreshold).toBe(7);
    expect(await stop(cfg, null)).toBeUndefined();
  });

  it("FR-8: a scope named like an object property gets the global values", () => {
    const cfg = config(`[nudge.scopes.sample-app]\nenabled = false\n`);
    expect(resolveNudgeConfig(cfg.nudge, "constructor").enabled).toBe(true);
  });

  it("FR-8: an unknown key in a scope table is a clear error", () => {
    const load = () => config(`[nudge.scopes.sample-app]\nturn_threshold = 3\n`);
    expect(load).toThrow(/unknown key .*turn_threshold.*allowed keys are enabled, min_minutes_between, turns_threshold, completion_markers/);
    expect(load).toThrow(/sample-app/);
  });

  it("FR-8: a bad scope table still leaves the hook exiting 0", async () => {
    const path = configFile(`[nudge.scopes.sample-app]\nturn_threshold = 3\n`);
    // An unknown event returns before stdin is read, after the config has been loaded.
    await expect(run(["no-such-event", "--client", "claude-code", "--config", path])).resolves.toBe(0);
  });

  describe("a session whose scope changes", () => {
    it("FR-8: the nudge names the new scope, not the disabled one the session started in", async () => {
      const cfg = config(`[nudge.scopes.notes]\nenabled = false\n[nudge.scopes.sample-app]\nturns_threshold = 1\n`);
      const dir = freshDataDir();
      expect(await stop(cfg, "notes", undefined, "still working", dir)).toBeUndefined();
      const reason = (await stop(cfg, "sample-app", undefined, "still working", dir))?.block?.reason;
      expect(reason).toContain('scope "sample-app"');
      expect(reason).not.toContain('scope "notes"');
    });

    it("FR-8: turns in one scope do not count toward another scope's threshold", async () => {
      const cfg = config(`[nudge]\nturns_threshold = 2\n`);
      const dir = freshDataDir();
      expect(await stop(cfg, "notes", undefined, "still working", dir)).toBeUndefined();
      expect(await stop(cfg, "sample-app", undefined, "still working", dir)).toBeUndefined();
      expect((await stop(cfg, "notes", undefined, "still working", dir))?.block?.reason).toContain('scope "notes"');
    });

    it("FR-8: the loop guard holds across the change, and each scope keeps its own rate limit", async () => {
      const cfg = config("");
      const dir = freshDataDir();
      expect((await stop(cfg, "notes", undefined, "done", dir))?.block).toBeDefined();
      expect(await stop(cfg, "sample-app", undefined, "done", dir)).toBeUndefined(); // loop guard: never twice in a row
      expect((await stop(cfg, "sample-app", undefined, "done", dir))?.block?.reason).toContain('scope "sample-app"'); // not limited by notes
      expect(await stop(cfg, "notes", undefined, "done", dir)).toBeUndefined(); // loop guard again
      expect(await stop(cfg, "notes", undefined, "done", dir)).toBeUndefined(); // notes was nudged moments ago
    });
  });
});
