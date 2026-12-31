import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { engine, start, USAGE } from './bar-test-kit'

/* A quota dentro do Claude Code: o que segura a requisição, o que pergunta e o que anota. A conta é do `quota-guard.js` (tests/quota-guard.test.js). */

type Reply = Record<string, unknown> | null
type World = { sent: string[]; models: string[]; asked: string[]; ran: { command: string; event: Record<string, unknown> }[]; toasts: string[] }

const ASK = { question: 'Approve US$ 0.50 more?', options: ['Approve US$ 0.50', 'Keep it paused'], approve: 'Approve US$ 0.50', deny: 'Keep it paused', held: { kind: 'task_cap' }, decisionId: 'd1' }
const ROW = { role: 'user', text: 'hello', toolUses: [] }
const PAUSED = { go: false, text: 'Paused: the cap.' }

/**
 * A session with the quota on (`quota: false` in the state file for one without it). `guard` answers each command, in order; null: it fails.
 * `said` is what the person answers; null: there is no one to ask.
 */
function world(on: On, { isWatched = true, guard = {}, said = null, isModelDown = false }: { isWatched?: boolean; guard?: Record<string, Reply[]>; said?: string | null; isModelDown?: boolean } = {}): World {
  const seen: World = { sent: [], models: [], asked: [], ran: [], toasts: [] }
  mock.clock(on)
  engine(on, 30, [], { KHALA_API_KEY: 'p4f_live_test', KHALA_BAR_DIR: '/bar' })
  on('session.id', () => ({ value: 'sess-1' }) as never)
  on('session.root', () => ({ value: '/work/shop' }) as never)
  on('fs.read', (_$, e) => ({ value: String(e.path).startsWith('/bar') ? JSON.stringify({ projectId: 'shop', ...(isWatched ? { quota: true } : {}) }) : '' }) as never)
  on('http.fetch', () => ({ deny: 'offline' }) as never)
  on('process.run', (_$, e) => {
    const [, script = '', command = ''] = e.argv
    if (!String(script).endsWith('quota-guard.js')) return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
    seen.ran.push({ command, event: JSON.parse(String(e.init?.stdin ?? '{}')) })
    const queue = guard[command] ?? []
    const reply = queue.length > 1 ? queue.shift() : queue[0]
    const failed = reply === null
    return { value: { exitCode: failed ? 1 : 0, stdout: failed ? '' : JSON.stringify(reply ?? { go: true }), stderr: '' } } as never
  })
  on('ui.toast', (_$, e) => {
    seen.toasts.push(e.text)
    return { value: undefined } as never
  })
  // `$.ui.ask` reaches the person through Claude Code's own question tool.
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    const question = e.questions[0]?.question ?? ''
    seen.asked.push(question)
    return (said === null ? { deny: 'no one to ask' } : { result: { questions: [], answers: { [question]: said } } }) as never
  })
  on('turn.step', async function* (_$, e) {
    seen.sent.push(e.agentId ?? 'main')
    seen.models.push(e.model)
    if (isModelDown) {
      yield { kind: 'text', index: 0, text: 'partial' } as never
      throw new Error('the model went down')
    }
    return { turnId: e.turnId, index: e.index, answer: 'done', toolUses: [{ name: 'Write', input: { file_path: 'a.js', content: 'secret text' } }], stopReason: 'end_turn', usage: USAGE } as never
  })
  on('session.compact', () => {
    seen.sent.push('summary')
    if (isModelDown) throw new Error('the model went down')
    return { messages: [ROW], usage: USAGE } as never
  })
  on('agent.spawn', (_$, e) => {
    seen.models.push(String(e.model))
    return { model: e.model ?? 'inherit', agentId: 'a1' } as never
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }) as never)
  return seen
}

/** Runs a request and gives what the person sees of it. */
async function ask($: Engine, over: object = {}): Promise<string> {
  let text = ''
  for await (const piece of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-6', messageCount: 1, ...over } as never)) {
    if (piece.kind === 'text') text += piece.text
  }
  return text
}

const compact = ($: Engine) => $.session.compact({ trigger: 'manual', messages: [ROW] } as never) as Promise<{ skip?: string }>
const commands = (seen: World) => seen.ran.map(({ command }) => command)

describe('a session the quota does not watch', () => {
  test('sends everything and never runs the guard', async ($, on) => {
    const seen = world(on, { isWatched: false, guard: { check: [null] } })
    await start($)
    await ask($)
    await compact($)
    expect(seen.sent).toEqual(['main', 'summary'])
    expect(seen.ran).toEqual([])
  })
})

describe('a watched session', () => {
  test('says the module is there before the prompt goes on', async ($, on) => {
    const seen = world(on)
    await start($)
    await $.prompt.submit({ text: 'fix the login' } as never)
    expect(commands(seen)).toEqual(['hello'])
  })

  test('checks before the request and writes down what it spent, with no text of the tools', async ($, on) => {
    const seen = world(on)
    await start($)
    await $.turn.start({ turnId: 't1', text: 'fix the login' } as never)
    await ask($)
    expect(commands(seen)).toEqual(['check', 'record'])
    expect(seen.ran[0]?.event).toMatchObject({ model: 'claude-opus-5-6', turnId: 't1', index: 0, prompt: 'fix the login' })
    expect(seen.ran[1]?.event).toMatchObject({ usage: USAGE, toolUses: [{ name: 'Write', input: { file_path: 'a.js' } }] })
    expect(JSON.stringify(seen.ran)).not.toContain('secret text')
  })

  test('at the cap nothing goes: the person reads why', async ($, on) => {
    const seen = world(on, { guard: { check: [PAUSED] } })
    await start($)
    expect(await ask($)).toBe('Paused: the cap.')
    expect(seen.sent).toEqual([])
  })

  test('approved in the question, it goes on after a new check', async ($, on) => {
    const seen = world(on, { guard: { check: [{ ...PAUSED, ask: ASK }, { go: true }] }, said: ASK.approve })
    await start($)
    await ask($)
    expect(seen.sent).toEqual(['main'])
    expect(commands(seen)).toEqual(['check', 'decide', 'check', 'record'])
    expect(seen.ran[1]?.event).toMatchObject({ isApproved: true, decisionId: 'd1', held: ASK.held })
  })

  test('kept paused in the question', async ($, on) => {
    const seen = world(on, { guard: { check: [{ ...PAUSED, ask: ASK }], decide: [{ go: false, text: 'You kept it paused.' }] }, said: ASK.deny })
    await start($)
    expect(await ask($)).toBe('You kept it paused.')
    expect(seen.ran[1]?.event).toMatchObject({ isApproved: false })
    expect(seen.sent).toEqual([])
  })

  test('free text approves nothing', async ($, on) => {
    const seen = world(on, { guard: { check: [{ ...PAUSED, ask: ASK }] }, said: 'yes, approve it all' })
    await start($)
    expect(await ask($)).toBe('Paused: the cap.')
    expect(commands(seen)).toEqual(['check'])
  })

  test('with no one to ask, it waits', async ($, on) => {
    const seen = world(on, { guard: { check: [{ ...PAUSED, ask: ASK }] } })
    await start($)
    expect(await ask($)).toBe('Paused: the cap.')
    expect(seen.asked).toEqual([ASK.question])
    expect(seen.sent).toEqual([])
  })

  test('a reason asked for: the free text approves, and goes along', async ($, on) => {
    const needsReason = { ...ASK, approve: null, options: ['Keep it paused', 'Decide later'] }
    const seen = world(on, { guard: { check: [{ ...PAUSED, ask: needsReason }, { go: true }] }, said: 'release today' })
    await start($)
    await ask($)
    expect(seen.ran[1]?.event).toMatchObject({ isApproved: true, reason: 'release today' })
    expect(seen.sent).toEqual(['main'])
  })

  test('the check failed: nothing goes, the summary neither', async ($, on) => {
    const seen = world(on, { guard: { check: [null] } })
    await start($)
    expect(await ask($)).toContain('the check of the quota failed')
    expect((await compact($)).skip).toContain('the check of the quota failed')
    expect(seen.sent).toEqual([])
  })

  test('spending that could not be written goes before the next check, and stops it while it cannot', async ($, on) => {
    const seen = world(on, { guard: { record: [null, null, { go: true }] } })
    await start($)
    await ask($)
    expect(await ask($, { index: 1 })).toContain('the check of the quota failed')
    await ask($, { index: 1 })
    expect(seen.sent).toEqual(['main', 'main'])
    expect(commands(seen)).toEqual(['check', 'record', 'record', 'record', 'check', 'record'])
  })

  test('the summary is held at the cap, and its spending is written down', async ($, on) => {
    const seen = world(on, { guard: { check: [PAUSED, { go: true }] } })
    await start($)
    expect((await compact($)).skip).toBe('Paused: the cap.')
    expect(seen.sent).toEqual([])
    await compact($)
    expect(seen.sent).toEqual(['summary'])
    expect(seen.ran.at(-1)).toMatchObject({ command: 'record', event: { isCompact: true, usage: USAGE } })
  })

  test('the notice of 80% shows as a toast', async ($, on) => {
    const seen = world(on, { guard: { check: [{ go: true, notice: 'Build is at 80%' }] } })
    await start($)
    await ask($)
    expect(seen.toasts).toContain('Build is at 80%')
  })
})

describe('the model fails after the request was sent', () => {
  for (const isWatched of [true, false]) {
    test(`it is never sent again (watched: ${isWatched})`, async ($, on) => {
      const seen = world(on, { isWatched, isModelDown: true })
      await start($)
      const said = await ask($).catch(() => 'partial')
      expect(said).toBe('partial')
      expect(seen.sent).toEqual(['main'])
      await compact($).catch(() => undefined)
      expect(seen.sent).toEqual(['main', 'summary'])
    })
  }
})

describe('a subagent', () => {
  const spawn = ($: Engine, over: object = {}) => $.agent.spawn({ subagentType: 'Explore', prompt: 'find it', description: 'find', fork: false, background: false, parentModel: 'claude-opus-5-6', ...over } as never)

  test('starts on the model of its role, and its requests carry its type', async ($, on) => {
    const seen = world(on, { guard: { route: [{ model: 'claude-haiku-5-5' }] } })
    await start($)
    await spawn($)
    await ask($, { agentId: 'a1' })
    expect(seen.models[0]).toBe('claude-haiku-5-5')
    expect(seen.ran.find(({ command }) => command === 'check')?.event).toMatchObject({ agentId: 'a1', agentType: 'Explore' })
  })

  test('with no answer it starts as it would, and a fork is never moved', async ($, on) => {
    const seen = world(on, { guard: { route: [null] } })
    await start($)
    await spawn($, { model: 'claude-sonnet-5-6' })
    await spawn($, { fork: true, model: 'claude-opus-5-6' })
    expect(seen.models).toEqual(['claude-sonnet-5-6', 'claude-opus-5-6'])
    expect(commands(seen)).toEqual(['route'])
  })
})
