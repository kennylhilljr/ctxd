import { expect, mock, test } from 'claude-code/testing'

const DONE = { turnId: 't1', reason: 'answer', answer: 'Done.', durationMs: 0, isAborted: false } as const

function stubProcess(on: Parameters<Parameters<typeof test>[1]>[1], stdout: string, calls: string[][]) {
  on('process.run', ($, e) => {
    calls.push(e.argv)
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
}

test('prints the ctxd sources line under an answer', async ($, on) => {
  const clock = mock.clock(on, { now: 100_000 })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc123' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  const calls: string[][] = []
  stubProcess(on, 'ctxd · 2 entries · 1 decision · 1 handoff\n', calls)

  await $.session.start({ cwd: '/work/sample-app', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't1' })
  const first = await $.turn.complete(DONE)
  expect(first.text).toBe('ctxd · 2 entries · 1 decision · 1 handoff')
  // The first turn reaches back past session start, so the SessionStart brief counts.
  expect(calls[0]).toEqual(['ctxd', 'sources-card', '--client', 'claude-code', '--session', 'abc123', '--since', '70000'])

  await clock.advance(5000)
  await $.turn.start({ turnId: 't2' })
  await $.turn.complete({ ...DONE, turnId: 't2' })
  expect(calls[1]?.at(-1)).toBe('105000')
})

test('adds nothing when ctxd prints nothing, for subagents, or for an aborted turn', async ($, on) => {
  mock.clock(on, { now: 100_000 })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc123' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  const calls: string[][] = []
  stubProcess(on, '', calls)

  await $.session.start({ cwd: '/work/sample-app', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't1' })
  expect((await $.turn.complete(DONE)).text).toBe('')
  expect((await $.turn.complete({ ...DONE, isAborted: true, reason: 'aborted' })).text).toBe('')
  expect((await $.turn.complete({ ...DONE, agentId: 'sub-1' })).text).toBe('')
  expect(calls).toHaveLength(1)
})

test('keeps quiet when ctxd is missing', async ($, on) => {
  mock.clock(on, { now: 100_000 })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'abc123' }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('process.run', () => ({ deny: 'ctxd: command not found' }))

  await $.session.start({ cwd: '/work/sample-app', surface: 'terminal', isInteractive: true })
  await $.turn.start({ turnId: 't1' })
  expect((await $.turn.complete(DONE)).text).toBe('')
})
