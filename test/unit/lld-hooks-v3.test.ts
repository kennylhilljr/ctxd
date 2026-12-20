import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexConfigToml } from "../../src/cli/install-hooks.js";

/** LLD Hooks v3 records the Codex facts confirmed in Spec v11 section 16, items 1, 2 and 9 (#232). */

const lld = readFileSync(join(process.cwd(), "docs", "lld", "LLD-hooks-v3.md"), "utf8");

describe("LLD Hooks v3 (Spec v11 section 16 items 1, 2 and 9)", () => {
  it("drops the stale Codex claims and verify notes on input fields", () => {
    expect(lld).not.toContain("[[hooks.PostCompact]]");
    expect(lld).not.toContain("Codex clamps hook timeouts to 3 seconds");
    expect(lld).not.toContain("(verify field names");
    expect(lld).not.toContain("(verify per client)");
    expect(lld).not.toContain("PostCompact output handling: verify");
    expect(lld).toContain("stop_hook_active");
    expect(lld).toContain("env_vars");
  });

  it("9.5's TOML block equals what ctxd install-hooks --client codex writes", () => {
    const section = lld.slice(lld.indexOf("### 9.5"));
    const match = /```toml\n([\s\S]*?)```/.exec(section);
    expect(match?.[1]).toBe(codexConfigToml());
  });

  it("is the hooks LLD the documentation map and Spec v11 link to", () => {
    expect(readFileSync(join(process.cwd(), "docs", "README.md"), "utf8")).toContain("lld/LLD-hooks-v3.md");
    expect(readFileSync(join(process.cwd(), "docs", "spec", "SPEC-v11.md"), "utf8")).toContain("../lld/LLD-hooks-v3.md");
  });
});
