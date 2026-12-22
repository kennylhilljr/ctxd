/**
 * Hook adapter descriptors (SPEC v6 section 9.7). The hook CLI core never branches on client
 * names directly; it asks the adapter for native event names, output format and timing limits.
 *
 * M2 scope note: these descriptors are transcribed from SPEC v6 9.1, 9.4 and 9.5, not verified
 * against a live Claude Code or Codex process (this build has no way to run one). The exact
 * `versions` ranges and field names are flagged "verify per client" in the spec itself; the
 * conformance-kit slice is where that gets pinned down against real (or at least carefully
 * researched) fixtures.
 *
 * The Codex input fields and limits are confirmed from the openai/codex source at rust-v0.145.0
 * (Spec v11 section 16, items 1 and 9; LLD Hooks v3 9.1, 9.5 and 9.7).
 */

export const CTXD_HOOK_EVENTS = [
  "session-start",
  "subagent-start",
  "user-prompt-submit",
  "pre-compact",
  "stop",
  "session-end",
  "pre-tool-use",
  "post-tool-use",
] as const;
export type CtxdHookEvent = (typeof CTXD_HOOK_EVENTS)[number];

export type HookOutputFormat = "stdout-text" | "additional-context" | "block-json" | "none";

export interface HookAdapter {
  id: string;
  /** Semver range the fixtures cover; see the file-level note above. */
  versions: string;
  events: Record<CtxdHookEvent, { native: string; output: HookOutputFormat; canBlock: boolean }>;
  /** Where to read inputs in the client's stdin JSON. */
  fields: {
    sessionId: string;
    cwd: string;
    source?: string;
    trigger?: string;
    prompt?: string;
    lastAssistantMessage?: string;
    stopHookActive?: string;
    toolName?: string;
    toolInput?: string;
    /** The tool's result on PostToolUse, read only for the sources-used card (HK-20). */
    toolResponse?: string;
  };
  limits: {
    defaultTimeoutMs: number;
    maxTimeoutMs: number;
    asyncSupported: boolean;
    sessionEndBudgetMs?: number;
    /**
     * ctxd's own cap on one whole hook call for this client (config, stdin and dispatch), in place
     * of 80% of defaultTimeoutMs (LLD Hooks 9.1). Set where the client's default is far longer than
     * the timeout ctxd installs.
     */
    hookBudgetMs?: number;
    /**
     * The timeout ctxd itself installs for each event, in milliseconds. When an event has an
     * entry, its deadline is 80% of that entry instead of 80% of defaultTimeoutMs, measured from
     * the start of the call (LLD Hooks 9.1).
     */
    installedTimeoutMs?: Readonly<Partial<Record<CtxdHookEvent, number>>>;
    sessionStartMaxChars?: number;
    /** Events whose output this client ignores even when present. */
    outputIgnoredOn?: CtxdHookEvent[];
  };
}

/**
 * The per-event timeouts `ctxd install-hooks --client claude-code` writes (src/cli/install-hooks.ts
 * reads them from here, so the two cannot drift). ctxd installs no UserPromptSubmit hook.
 */
export const CLAUDE_CODE_INSTALLED_TIMEOUT_MS: Readonly<Partial<Record<CtxdHookEvent, number>>> = {
  "session-start": 5000,
  "subagent-start": 5000,
  "pre-compact": 5000,
  stop: 5000,
  "session-end": 2000,
  "post-tool-use": 5000,
  "pre-tool-use": 3000,
};

export const CLAUDE_CODE_ADAPTER: HookAdapter = {
  id: "claude-code",
  versions: ">=1.0.0",
  events: {
    "session-start": { native: "SessionStart", output: "stdout-text", canBlock: false },
    "subagent-start": { native: "SubagentStart", output: "additional-context", canBlock: false },
    "user-prompt-submit": { native: "UserPromptSubmit", output: "additional-context", canBlock: false },
    "pre-compact": { native: "PreCompact", output: "none", canBlock: false },
    stop: { native: "Stop", output: "block-json", canBlock: true },
    "session-end": { native: "SessionEnd", output: "none", canBlock: false },
    "pre-tool-use": { native: "PreToolUse", output: "block-json", canBlock: true },
    "post-tool-use": { native: "PostToolUse", output: "none", canBlock: false },
  },
  fields: {
    sessionId: "session_id",
    cwd: "cwd",
    source: "source",
    lastAssistantMessage: "last_assistant_message",
    stopHookActive: "stop_hook_active",
    toolName: "tool_name",
    toolInput: "tool_input",
    toolResponse: "tool_response",
    prompt: "prompt",
  },
  limits: {
    defaultTimeoutMs: 600_000,
    maxTimeoutMs: 600_000,
    asyncSupported: true,
    sessionEndBudgetMs: 1500,
    // Claude Code's 600 s default never applies to the hooks ctxd installs (#277).
    installedTimeoutMs: CLAUDE_CODE_INSTALLED_TIMEOUT_MS,
    sessionStartMaxChars: 9500,
  },
};

export const CODEX_ADAPTER: HookAdapter = {
  id: "codex",
  versions: ">=0.145.0",
  events: {
    "session-start": { native: "SessionStart", output: "stdout-text", canBlock: false },
    "subagent-start": { native: "SubagentStart", output: "additional-context", canBlock: false },
    "user-prompt-submit": { native: "UserPromptSubmit", output: "additional-context", canBlock: false },
    "pre-compact": { native: "PreCompact", output: "none", canBlock: false },
    stop: { native: "Stop", output: "block-json", canBlock: true },
    "session-end": { native: "SessionEnd", output: "none", canBlock: false },
    "pre-tool-use": { native: "PreToolUse", output: "block-json", canBlock: true },
    "post-tool-use": { native: "PostToolUse", output: "none", canBlock: false },
  },
  fields: {
    sessionId: "session_id",
    cwd: "cwd",
    // SessionStart sends `source` (startup, resume, clear, compact); PreCompact and PostCompact send `trigger`.
    source: "source",
    trigger: "trigger",
    lastAssistantMessage: "last_assistant_message",
    stopHookActive: "stop_hook_active",
    toolName: "tool_name",
    toolInput: "tool_input",
    prompt: "prompt",
  },
  limits: {
    // Codex gives command hooks 600 s by default and sets no upper bound outside SessionEnd
    // (codex-rs hooks/src/engine/discovery.rs).
    defaultTimeoutMs: 600_000,
    maxTimeoutMs: Number.POSITIVE_INFINITY,
    // HK-6: a hook finishes within 1 s worst case, well inside the `timeout = 3` ctxd installs
    // on every Codex hook (src/cli/install-hooks.ts).
    hookBudgetMs: 1000,
    // `async` is honored only on SessionEnd, which then runs synchronously; on every other event
    // Codex skips an async hook with a warning (hooks/src/engine/discovery.rs).
    asyncSupported: false,
    // SessionEnd defaults to 1 s and is clamped to at most 3 s (hooks/src/events/session_end.rs).
    sessionEndBudgetMs: 3000,
    outputIgnoredOn: ["session-end"],
  },
};

export const ADAPTERS: Readonly<Record<string, HookAdapter>> = {
  "claude-code": CLAUDE_CODE_ADAPTER,
  codex: CODEX_ADAPTER,
};
