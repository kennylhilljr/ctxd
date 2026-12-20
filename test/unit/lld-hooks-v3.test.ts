import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codexConfigToml } from "../../src/cli/install-hooks.js";

/**
 * LLD Hooks v3 recorded the Codex facts confirmed in Spec v11 section 16, items 1, 2 and 9 (#232).
 * Later versions keep them, so this checks whichever Hooks LLD the documentation map lists.
 */

const docs = join(process.cwd(), "docs");
const map = readFileSync(join(docs, "README.md"), "utf8");
const hooksPath = /\[Hooks v\d+\]\((lld\/LLD-hooks-v\d+\.md)\)/.exec(map)![1]!;
const specPath = /\[Spec v\d+\]\((spec\/SPEC-v\d+\.md)\)/.exec(map)![1]!;
const lld = readFileSync(join(docs, hooksPath), "utf8");

describe("LLD Hooks v3 and later (Spec v11 section 16 items 1, 2 and 9)", () => {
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

  it("is at least v3, and the latest Spec links to the hooks LLD the documentation map lists", () => {
    expect(Number(/-v(\d+)\.md$/.exec(hooksPath)![1])).toBeGreaterThanOrEqual(3);
    expect(readFileSync(join(docs, specPath), "utf8")).toContain(`../${hooksPath}`);
  });
});
