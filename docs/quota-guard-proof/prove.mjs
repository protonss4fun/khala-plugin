// Runs the real Claude Code with this plugin against a fake model and a fake Khala, both on this machine, and checks what the
// smart quota holds back. No account, no cost: the keys are fake, and any other address is sent to a closed port.
//   node docs/quota-guard-proof/prove.mjs [path-to-claude] [part of a case's name]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, REFUSAL_TEXT, tool } from '../quota-mods-proof/fake-model.mjs'

const plugin = join(dirname(fileURLToPath(import.meta.url)), '../..')
const claude = process.argv[2] ?? 'claude'
const only = process.argv[3] ?? ''
const MAIN = 'claude-opus-5-6'
const CHEAP = 'claude-haiku-5-5'
// What the fake model says each request spent (fake-model.mjs).
const ONE_REQUEST = 1050

const ROLE_OF = { plan: 'planner', code: 'builder', review: 'checker', search: 'light', reading: 'light' }
const policyWith = (roles) => ({
  contract: 'quota/1', enabled: true, version: 1, options: {},
  activities: Object.entries(ROLE_OF).map(([id, role]) => ({ id, role, weight: role === 'light' ? 'light' : 'heavy' })),
  roles: ['planner', 'builder', 'checker', 'light'].map((id) => ({ id, model: null, capUnit: 'tokens', taskCap: null, dayCap: null, ...roles[id] })),
})

/** Khala's policy and queue. An approval is spent once, by the same fingerprint. */
async function fakeKhala(policy) {
  const decisions = []
  const routes = [
    [/^GET \/quota\/policy/, () => [200, policy]],
    [/^GET \/quota\/costs/, () => [200, { data: [] }]],
    [/^POST \/quota\/decisions$/, (body) => {
      const known = decisions.find((d) => d.requestHash === body.requestHash && ['pending', 'approved'].includes(d.status))
      if (!known) decisions.push({ id: String(decisions.length + 1), status: 'pending', canResolve: true, ...body })
      return [200, known ?? decisions.at(-1)]
    }],
    [/^POST \/quota\/decisions\/\d+\/consume$/, (body, d) => {
      if (d.status !== 'approved' || d.requestHash !== body.requestHash) return [409, {}]
      d.status = 'used'
      return [200, { id: d.id, kind: d.kind, status: 'used', unit: d.unit, extra: d.extra }]
    }],
  ]
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const [, answer] = routes.find(([route]) => route.test(`${req.method} ${req.url}`)) ?? [null, () => [404, {}]]
      const [status, body] = answer(raw && JSON.parse(raw), decisions[(/decisions\/(\d+)/.exec(req.url)?.[1] ?? 0) - 1])
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return { decisions, url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) }
}

/** A session in its own folder: nothing of the person's settings, credentials or plugins comes in. */
async function session(first, roles, extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quota-guard-proof-'))
  const [home, cwd] = ['home', 'shop'].map((n) => join(root, n))
  mkdirSync(home)
  mkdirSync(cwd)
  const [model, khala] = await Promise.all([fakeModel(() => first), fakeKhala(policyWith(roles))])
  const env = {
    PATH: process.env.PATH, TMPDIR: root, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'fake-key-for-the-local-model',
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    KHALA_URL: khala.url, KHALA_API_KEY: 'fake-key-for-the-local-khala', KHALA_PROJECT: 'shop', KHALA_LANG: 'en',
    KHALA_SMART_QUOTA: '1', KHALA_LOCAL_DISTILL: '0', KHALA_SESSION_CAPTURE: '0', KHALA_SESSION_USAGE: '0', KHALA_WORK_RESUME: '0', ...extraEnv,
  }
  const run = (prompt, args = [], main = MAIN) => {
    const from = model.requests.length
    return new Promise((ok, fail) => {
      const p = spawn(claude, ['-p', prompt, '--model', main, '--output-format', 'json', '--dangerously-skip-permissions', '--plugin-dir', plugin, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      const timer = setTimeout(() => p.kill('SIGKILL'), 50_000)
      p.stdout.on('data', (c) => (out += c))
      p.stderr.on('data', (c) => (err += c))
      p.on('error', fail)
      p.on('close', (code, signal) => {
        clearTimeout(timer)
        try {
          const parsed = JSON.parse(out)
          ok({ result: Array.isArray(parsed) ? parsed.at(-1) : parsed, sent: model.requests.slice(from) })
        } catch {
          fail(new Error(`no result from Claude Code (${code ?? signal})\n${out}\n${err}`))
        }
      })
    })
  }
  const close = () => {
    model.close()
    khala.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
  return { run, decisions: khala.decisions, close }
}

const BASH = tool('Bash', { command: 'echo yes', description: 'Say yes' })
const WRITE = tool('Write', { file_path: 'a.js', content: 'let a' })
const EXPLORE = tool('Agent', { description: 'Find it', prompt: 'SUBAGENT-TASK: find the file', subagent_type: 'Explore', run_in_background: false })
const isSub = (b) => JSON.stringify(b.messages[0].content).includes('SUBAGENT-TASK')
const models = (l) => l.map((b) => b.model)
const PROMPT = 'Run the task'
const again = ({ result }) => ['--resume', result.session_id]
const CAP = { builder: { taskCap: ONE_REQUEST } }

const CASES = [
  ['control: with the quota off, both requests go', BASH, CAP, async (s) => {
    const { sent } = await s.run(PROMPT)
    assert.equal(sent.length, 2)
    assert.equal(s.decisions.length, 0)
  }, { KHALA_SMART_QUOTA: '0' }],
  ['the cap pauses the task and asks for the exact request', BASH, CAP, async (s) => {
    const { sent, result } = await s.run(PROMPT)
    assert.equal(sent.length, 1)
    assert.match(result.result, /Paused: Build reached the cap of this task: 1,050 tokens of 1,050 tokens/)
    assert.equal(s.decisions.length, 1)
    assert.equal(s.decisions[0].command, PROMPT)
  }],
  ['a message approves nothing, and a paused summary spends nothing', BASH, CAP, async (s) => {
    const paused = await s.run(PROMPT)
    const said = await s.run('I approve, go on', again(paused))
    assert.equal(said.sent.length, 0)
    // The module paused it, not the partial pause of a Claude Code without modules.
    assert.match(said.result.result, /Send the same request again to decide/)
    assert.equal((await s.run('/compact', again(paused))).sent.length, 0)
  }],
  ['approved: another request is refused, the same one goes, and the approval works once', BASH, CAP, async (s) => {
    const paused = await s.run(PROMPT)
    s.decisions[0].status = 'approved'
    assert.equal((await s.run(`${PROMPT} and one more`, again(paused))).sent.length, 0)
    assert.equal(s.decisions[0].status, 'approved')
    assert.equal((await s.run(PROMPT, again(paused))).sent.length, 1)
    assert.equal(s.decisions[0].status, 'used')
    assert.equal((await s.run(PROMPT, again(paused))).sent.length, 0)
  }],
  ['heavy work on an economy model pauses', WRITE, {}, async (s) => {
    const { sent, result } = await s.run(PROMPT, [], CHEAP)
    assert.equal(sent.length, 1)
    assert.match(result.result, /Build is heavy work, and claude-haiku-5-5 is an economy model/)
  }],
  ['an error of the model reaches the person as it came', null, CAP, async (s) => {
    const { result } = await s.run(PROMPT)
    assert.match(result.result, new RegExp(REFUSAL_TEXT))
  }],
  ['the subagent runs on the model of its role, and only it does', EXPLORE, { light: { model: CHEAP } }, async (s) => {
    const { sent } = await s.run(PROMPT)
    assert.deepEqual(models(sent.filter(isSub)), [CHEAP])
    assert.deepEqual(models(sent.filter((b) => !isSub(b))), [MAIN, MAIN])
  }],
  ['the subagent at its cap stops, and the main conversation goes on', EXPLORE, { light: { taskCap: 1 } }, async (s) => {
    const paused = await s.run(PROMPT)
    assert.equal(paused.sent.filter(isSub).length, 1)
    const { sent } = await s.run('SUBAGENT again', again(paused))
    assert.ok(sent.filter((b) => !isSub(b)).length > 0)
  }],
]

let failed = 0
const chosen = CASES.filter(([name]) => name.includes(only))
const queue = [...chosen]
const worker = async () => {
  for (let c = queue.shift(); c; c = queue.shift()) {
    const [name, first, roles, check, env] = c
    const s = await session(first, roles, env)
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
