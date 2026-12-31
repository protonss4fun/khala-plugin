// Runs the real Claude Code against a fake model on this machine and checks what a mod can hold back.
// No account, no cost: the key is fake, and any address but this machine is sent to a closed port.
//   node docs/quota-mods-proof/prove.mjs [path-to-claude] [part of a case's name]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const claude = process.argv[2] ?? 'claude'
const only = process.argv[3] ?? ''
const MAIN = 'claude-opus-5-6'
const CHEAP = 'claude-haiku-5-5'

const text = (t) => ({ type: 'text', text: t })
const tool = (name, input) => ({ type: 'tool_use', id: `toolu_${name}_1`, name, input })

/** What the fake model answers: a tool on the first request, then the end. The subagent only says "found". */
function reply(body, first) {
  if (JSON.stringify(body.messages[0].content).includes('SUBAGENT-TASK')) return [text('found')]
  return JSON.stringify(body.messages).includes('tool_result') ? [text('done')] : [first]
}

/** The answer as the API streams it. */
function stream(res, body, blocks) {
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  const usage = { input_tokens: 1000, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } })
  blocks.forEach((block, index) => {
    const isText = block.type === 'text'
    send('content_block_start', { index, content_block: isText ? text('') : { ...block, input: {} } })
    send('content_block_delta', { index, delta: isText ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    send('content_block_stop', { index })
  })
  send('message_delta', { delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 50 } })
  send('message_stop', {})
  res.end()
}

async function fakeModel(getFirst) {
  const requests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return res.writeHead(404).end('{}')
      const body = JSON.parse(raw)
      if (req.url.includes('count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1000}')
      requests.push(body)
      if (body.stream) return stream(res, body, reply(body, getFirst()))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [text('ok')], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }))
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) }
}

/** Sessions still open: an interrupted run closes them too. */
const open = new Set()
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]])
  process.on(signal, () => {
    open.forEach((close) => close())
    process.exit(code)
  })

/** A session in its own folder: nothing of the person's settings, credentials or plugins comes in. */
async function session(first) {
  const root = mkdtempSync(join(tmpdir(), 'quota-proof-'))
  const [mod, home, cwd] = ['mod', 'home', 'work'].map((n) => join(root, n))
  cpSync(join(here, 'mod'), mod, { recursive: true })
  mkdirSync(home)
  mkdirSync(cwd)
  const model = await fakeModel(() => first)
  const env = {
    PATH: process.env.PATH, TMPDIR: root, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'fake-key-for-the-local-model',
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  }
  const children = new Set()
  const run = (scenario, args = [], prompt = 'Run the task') => {
    writeFileSync(join(mod, 'hooks/scenario.ts'), `export const scenario: string = '${scenario}'\n`)
    const from = model.requests.length
    return new Promise((ok, fail) => {
      const p = spawn(claude, ['-p', prompt, '--model', MAIN, '--output-format', 'json', '--dangerously-skip-permissions', '--plugin-dir', mod, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      children.add(p)
      let out = ''
      let err = ''
      const timer = setTimeout(() => p.kill('SIGKILL'), 50_000)
      p.stdout.on('data', (c) => (out += c))
      p.stderr.on('data', (c) => (err += c))
      p.on('error', fail)
      p.on('close', (code, signal) => {
        clearTimeout(timer)
        children.delete(p)
        try {
          const parsed = JSON.parse(out)
          ok({ result: Array.isArray(parsed) ? parsed.at(-1) : parsed, sent: model.requests.slice(from) })
        } catch {
          fail(new Error(`${scenario}: no result from Claude Code (${code ?? signal}, ${model.requests.length - from} requests)\n${out}\n${err}`))
        }
      })
    })
  }
  const close = () => {
    children.forEach((p) => p.kill('SIGKILL'))
    model.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    open.delete(close)
  }
  open.add(close)
  return { run, ran: () => existsSync(join(cwd, 'ran.txt')), close }
}

const BASH = tool('Bash', { command: 'echo yes > ran.txt', description: 'Leave a mark' })
const AGENT = tool('Agent', { description: 'Find it', prompt: 'SUBAGENT-TASK: find the file', subagent_type: 'general-purpose', run_in_background: false })
const isSub = (b) => JSON.stringify(b.messages[0].content).includes('SUBAGENT-TASK')
const models = (l) => l.map((b) => b.model)

const CASES = [
  ['control: with no pause, the tool runs and the model is called twice', BASH, async (s) => {
    const { sent } = await s.run('none')
    assert.deepEqual(models(sent), [MAIN, MAIN])
    assert.ok(s.ran())
  }],
  ['pause before the first request: nothing reaches the model, and the notice reaches the person', BASH, async (s) => {
    const { sent, result } = await s.run('pause')
    assert.equal(sent.length, 0)
    assert.match(result.result, /Paused: over the cap/)
    assert.equal(result.total_cost_usd, 0)
  }],
  ['pause in the middle of a turn: the tool ran, and the next request is not sent', BASH, async (s) => {
    const { sent, result } = await s.run('pause-mid-turn')
    assert.equal(sent.length, 1)
    assert.ok(s.ran())
    assert.match(result.result, /Paused: over the cap/)
  }],
  ['going on after the pause: the resumed session keeps the conversation and the tool result', BASH, async (s) => {
    const paused = await s.run('pause-mid-turn')
    assert.equal(paused.sent.length, 1)
    assert.match(paused.result.result, /Paused: over the cap/)
    const { sent } = await s.run('none', ['--resume', paused.result.session_id])
    assert.equal(sent.length, 1)
    assert.match(JSON.stringify(sent[0].messages), /tool_result/)
  }],
  ['pause only the subagent: none of its requests is sent, the main conversation goes on', AGENT, async (s) => {
    const { sent } = await s.run('pause-subagent')
    assert.equal(sent.filter(isSub).length, 0)
    assert.equal(sent.length, 2)
  }],
  ['control: with no choice made, the subagent uses the session\'s model', AGENT, async (s) => {
    const { sent } = await s.run('none')
    assert.deepEqual(models(sent.filter(isSub)), [MAIN])
  }],
  ['choose the subagent\'s model: only it changes', AGENT, async (s) => {
    const { sent } = await s.run('subagent-model')
    assert.deepEqual(models(sent.filter(isSub)), [CHEAP])
    assert.deepEqual(models(sent.filter((b) => !isSub(b))), [MAIN, MAIN])
  }],
  ['change the main model for one request: the next one is back to the session\'s', BASH, async (s) => {
    const { sent } = await s.run('main-model')
    assert.deepEqual(models(sent), [CHEAP, MAIN])
  }],
  ['holding only `turn.step` is not enough: the summary of the conversation still asks the model', BASH, async (s) => {
    const { result } = await s.run('none')
    const { sent } = await s.run('pause-steps-only', ['--resume', result.session_id], '/compact')
    assert.ok(sent.length > 0)
  }],
  ['holding `session.compact` too: nothing is sent, and the conversation stays whole', BASH, async (s) => {
    const { result } = await s.run('none')
    const paused = await s.run('pause', ['--resume', result.session_id], '/compact')
    assert.equal(paused.sent.length, 0)
    const { sent } = await s.run('none', ['--resume', result.session_id])
    assert.match(JSON.stringify(sent[0].messages), /tool_result/)
  }],
  ['a check of the summary that fails, with a guard, pauses too', BASH, async (s) => {
    const { result } = await s.run('none')
    const { sent } = await s.run('broken-compact', ['--resume', result.session_id], '/compact')
    assert.equal(sent.length, 0)
  }],
  ['a check that fails with no guard lets the request through', BASH, async (s) => {
    const { sent } = await s.run('broken')
    assert.equal(sent.length, 2)
  }],
  ['a check that fails with a guard pauses', BASH, async (s) => {
    const { sent, result } = await s.run('broken-guarded')
    assert.equal(sent.length, 0)
    assert.match(result.result, /Paused: over the cap/)
  }],
]

let failed = 0
const chosen = CASES.filter(([name]) => name.includes(only))
const queue = [...chosen]
const worker = async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    const [name, first, check] = c
    const s = await session(first)
    try {
      await check(s)
      process.stdout.write(`ok    ${name}\n`)
    } catch (e) {
      failed += 1
      process.stdout.write(`FAIL  ${name}\n      ${String(e.message).slice(0, 900)}\n`)
    } finally {
      s.close()
    }
  }
}
await Promise.all([worker(), worker(), worker(), worker()])
process.stdout.write(`${chosen.length - failed} of ${chosen.length} passed\n`)
process.exitCode = failed || !chosen.length ? 1 : 0
