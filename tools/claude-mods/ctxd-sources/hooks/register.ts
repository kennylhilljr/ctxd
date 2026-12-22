import type { Register } from 'claude-code'

/**
 * ctxd-sources: the sources-used card (ctxd HK-20, LLD: Hooks v6 section 9.11). Under each answer
 * in the main conversation it prints one line naming the ctxd entries that were injected or read
 * during that turn, for example `ctxd · 6 entries · 2 decisions · 1 handoff`. ctxd's own hooks
 * record the references (behind the `hooks.sources_card` flag, off by default); this mod only asks
 * `ctxd sources-card` for the turn's line and prints it. With the flag off, or nothing recorded,
 * the command prints nothing and the mod adds nothing. It never blocks or changes anything.
 *
 * A turn's window opens when the previous main-conversation turn completed, so references the
 * hooks record between answers (prompt hints, a brief re-injected after compaction) count toward
 * the next answer, whatever order Claude Code runs its settings hooks and this mod's events in.
 */

/** SessionStart's brief is recorded around the time the session starts, a little before this mod hears of it. */
const SESSION_START_SLACK_MS = 30_000

let windowStart: number | null = null

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    windowStart = Math.max(0, (await $.clock.now()) - SESSION_START_SLACK_MS)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId) return ran
    if (windowStart === null) {
      // Loaded after the session started: the first full turn starts at this answer.
      windowStart = await $.clock.now()
      return ran
    }
    const since = windowStart
    windowStart = await $.clock.now()
    if (e.isAborted || e.reason !== 'answer') return ran
    let line = ''
    try {
      const sessionId = await $.session.id()
      const out = await $.process.run(['ctxd', 'sources-card', '--client', 'claude-code', '--session', sessionId, '--since', String(since)], {
        timeoutMs: 3000,
      })
      if (out.exitCode === 0) line = out.stdout.trim().split('\n')[0] ?? ''
    } catch {
      line = ''
    }
    if (!line) return ran
    const theirs = ran && typeof ran.text === 'string' ? ran.text : ''
    return { ...ran, text: theirs ? `${theirs}\n${line}` : line }
  })
}
