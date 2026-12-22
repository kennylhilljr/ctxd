import { describe, expect, it } from "vitest";
import { dispatchBudgetMs, hookBudgetMs } from "../../src/cli/hook.js";
import { claudeCodeHooksConfig } from "../../src/cli/install-hooks.js";
import { CLAUDE_CODE_ADAPTER, CLAUDE_CODE_INSTALLED_TIMEOUT_MS, CODEX_ADAPTER, type CtxdHookEvent } from "../../src/hooks/adapters.js";

/**
 * HK-6 and LLD Hooks 9.1 (#277): Claude Code's hook deadline comes from the per-event timeout
 * `ctxd install-hooks --client claude-code` installs, not from Claude Code's 600 s default.
 */

type Installed = { hooks: Record<string, { hooks: { args: string[]; timeout: number }[] }[]> };

function installedTimeouts(): Map<CtxdHookEvent, number> {
  const out = new Map<CtxdHookEvent, number>();
  for (const groups of Object.values((claudeCodeHooksConfig() as Installed).hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks) out.set(hook.args[1] as CtxdHookEvent, hook.timeout * 1000);
    }
  }
  return out;
}

describe("HK-6: Claude Code hook budgets follow the timeouts ctxd installs (LLD Hooks 9.1, #277)", () => {
  it("the installed settings and the adapter's installedTimeoutMs are the same table", () => {
    const installed = installedTimeouts();
    expect([...installed.keys()].sort()).toEqual(Object.keys(CLAUDE_CODE_INSTALLED_TIMEOUT_MS).sort());
    for (const [event, timeoutMs] of installed) expect(CLAUDE_CODE_INSTALLED_TIMEOUT_MS[event], event).toBe(timeoutMs);
    expect(CLAUDE_CODE_ADAPTER.limits.installedTimeoutMs).toBe(CLAUDE_CODE_INSTALLED_TIMEOUT_MS);
  });

  it("every installed event's budget is below its installed timeout", () => {
    for (const [event, timeoutMs] of installedTimeouts()) expect(hookBudgetMs(event, CLAUDE_CODE_ADAPTER), event).toBeLessThan(timeoutMs);
    const expected: Record<string, number> = {
      "session-start": 1000,
      stop: 1000,
      "subagent-start": 4000,
      "pre-compact": 4000,
      "post-tool-use": 4000,
      "session-end": 1600,
      "pre-tool-use": 2400,
    };
    for (const [event, ms] of Object.entries(expected)) expect(hookBudgetMs(event as CtxdHookEvent, CLAUDE_CODE_ADAPTER), event).toBe(ms);
  });

  it("an event ctxd does not install falls back to 80% of the client default", () => {
    expect(hookBudgetMs("user-prompt-submit", CLAUDE_CODE_ADAPTER)).toBe(480_000);
    expect(dispatchBudgetMs("user-prompt-submit", CLAUDE_CODE_ADAPTER, 1000)).toBe(480_000);
  });

  it("time already spent in the call comes out of an installed event's budget", () => {
    expect(dispatchBudgetMs("pre-tool-use", CLAUDE_CODE_ADAPTER, 1000)).toBe(1400);
    expect(dispatchBudgetMs("pre-tool-use", CLAUDE_CODE_ADAPTER, 3000)).toBe(0);
    expect(dispatchBudgetMs("session-end", CLAUDE_CODE_ADAPTER, 500)).toBe(1100);
    expect(dispatchBudgetMs("session-start", CLAUDE_CODE_ADAPTER, 3500)).toBe(500);
    expect(dispatchBudgetMs("session-start", CLAUDE_CODE_ADAPTER, 0)).toBe(1000);
  });

  it("Codex keeps its own 1 s cap and declares no installed table", () => {
    expect(CODEX_ADAPTER.limits.installedTimeoutMs).toBeUndefined();
    expect(hookBudgetMs("pre-tool-use", CODEX_ADAPTER)).toBe(1000);
  });
});
