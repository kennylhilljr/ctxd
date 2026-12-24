import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CTXD_BLOCK_START,
  codexConfigPath,
  codexConfigToml,
  installCodexHooks,
  uninstallCodexHooks,
} from "../../src/cli/install-hooks.js";

const COMMAND = "ctxd hook subagent-start --client codex";

/** The whole entry: exactly type, command and timeout, so no async setting. */
const ENTRY = [{ hooks: [{ type: "command", command: COMMAND, timeout: 3 }] }];

function subagentStart(toml: string): unknown {
  return (parseToml(toml) as { hooks: Record<string, unknown> }).hooks.SubagentStart;
}

describe("Codex config includes the SubagentStart hook (HK-2)", () => {
  let home: string;
  let path: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ctxd-codex-subagent-"));
    path = codexConfigPath(home);
    mkdirSync(join(home, ".codex"), { recursive: true });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("HK-2: the generated text has the entry", () => {
    expect(subagentStart(codexConfigToml())).toEqual(ENTRY);
  });

  it("HK-2: the deploy file has the entry and agrees with the generated text", () => {
    const deploy = readFileSync(join(process.cwd(), "deploy", "clients", "codex-config.toml"), "utf8");
    expect(subagentStart(deploy)).toEqual(ENTRY);
    expect(deploy.endsWith(codexConfigToml())).toBe(true);
  });

  it("HK-2: installing again over an older config adds the entry once, keeps the owner's settings, and uninstall removes it", () => {
    const before = `model = "example-model"\n\n[mcp_servers.other]\ncommand = "other"\n`;
    const after = `\n[[hooks.SubagentStart]]\n[[hooks.SubagentStart.hooks]]\ntype = "command"\ncommand = "owner-tool"\ntimeout = 9\n`;
    writeFileSync(path, before);
    installCodexHooks(path);
    // Turn the install into one written before this entry existed, then add owner settings below it.
    const older = readFileSync(path, "utf8").replace(/\[\[hooks\.SubagentStart\]\]\n[\s\S]*?\n\n/, "");
    expect(older).toContain(CTXD_BLOCK_START);
    expect(older).not.toContain(COMMAND);
    writeFileSync(path, `${older}${after}`);

    expect(installCodexHooks(path).changed).toBe(true);
    expect(installCodexHooks(path).changed).toBe(false);

    const written = readFileSync(path, "utf8");
    expect(written.split(COMMAND)).toHaveLength(2);
    expect(written.startsWith(before)).toBe(true);
    expect(written.endsWith(after)).toBe(true);
    expect(subagentStart(written)).toEqual([...ENTRY, { hooks: [{ type: "command", command: "owner-tool", timeout: 9 }] }]);

    uninstallCodexHooks(path);
    expect(readFileSync(path, "utf8")).toBe(`${before}${after}`);
  });
});
