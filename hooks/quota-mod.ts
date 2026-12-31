import type { AgentSpawnInput, EngineInterface, SessionCompactInput, SessionCompactResult, TurnStepInput, TurnStepResult } from 'claude-code'

/*
 * The smart quota inside Claude Code: it holds a request back BEFORE it reaches the model, asks the person, and tells the
 * guard what each request spent. The rules live in `quota-guard.js`; this file only takes them to the engine. The hooks are
 * registered in `session-bar.tsx`: a module may hook each event once, and the bar hooks `turn.step` too.
 *
 * Two events reach the model: `turn.step` (each request of a conversation) and `session.compact` (summing one up). Both are
 * hooked, and both pause when the check itself fails: a broken check never lets the spending go on.
 * docs/quota-mods-proof shows why both are needed. Functions are declared with `function`: `claude plugin validate` follows `$`
 * through an import only into those.
 *
 * In a session the quota does not watch, none of this runs: the bar's module reads one small file per request and goes on.
 */

type Ask = {
  question: string
  options: string[]
  /** The answer that approves; null when the approval has to carry a reason, written in the free text. */
  approve: string | null
  deny: string
  held: unknown
  decisionId: string | null
}
type Verdict = { go: boolean; text?: string; notice?: string; ask?: Ask }
type Request = { sessionId: string; root: string; model: string; turnId?: string; index?: number; agentId?: string; agentType?: string; prompt?: string; isCompact?: boolean }

// Longer than the guard's own timeouts added up (session, day, decision, account).
const GUARD_TIMEOUT_MS = 20_000
// One question per thing that holds the request: the task's cap, the day's, the model.
const MAX_QUESTIONS = 4
const MAX_KEPT = 200

/** What `turn.start` and `agent.spawn` said, for the first request that follows: the guard keeps it from then on. */
const prompts = new Map<string, string>()
const agentTypes = new Map<string, string>()
/** The spending the guard could not write down yet. It goes before the next check, or the next check fails. */
const unrecorded: object[] = []
/** The model of each loop's last request, for its summary: the summary's usage does not name one. */
const models = new Map<string, string>()
const MAIN = ''

function keep(map: Map<string, string>, key: string, value: string) {
  map.set(key, value)
  const oldest = map.keys().next().value
  if (map.size > MAX_KEPT && oldest !== undefined) map.delete(oldest)
}

/** Runs one command of the guard. Rejects when it fails. */
async function guard<T>($: EngineInterface, command: string, event: object): Promise<T> {
  const argv = ['node', `${$.plugin.root}/hooks/quota-guard.js`, command]
  const done = await $.process.run(argv, { stdin: JSON.stringify(event), timeoutMs: GUARD_TIMEOUT_MS })
  if (done.exitCode !== 0) throw new Error(`quota-guard ${command} failed`)
  return JSON.parse(done.stdout) as T
}

async function sessionOf($: EngineInterface) {
  return { sessionId: String((await $.session.id()) || ''), root: String((await $.session.root()) || '') }
}

async function typeOf($: EngineInterface, agentId: string): Promise<string> {
  const known = agentTypes.get(agentId)
  if (known !== undefined) return known
  const listed = (await $.agent.list()).find(agent => agent.id === agentId)
  return listed?.type ?? ''
}

async function requestOf($: EngineInterface, e: TurnStepInput): Promise<Request> {
  const agent = e.agentId === undefined ? {} : { agentId: e.agentId, agentType: await typeOf($, e.agentId) }
  return { ...(await sessionOf($)), model: e.model, turnId: e.turnId, index: e.index, prompt: prompts.get(e.turnId) ?? '', ...agent }
}

/** The id of a piece of spending: a retry after half of it was written does not count it again. */
const recordId = () => Math.random().toString(36).slice(2)

/** Writes down what was spent. What fails stays for the next check. Subagents get here at the same time: each piece is taken out first. */
async function flush($: EngineInterface) {
  for (let piece = unrecorded.shift(); piece; piece = unrecorded.shift()) {
    try {
      await guard($, 'record', piece)
    } catch (error) {
      unrecorded.unshift(piece)
      throw error
    }
  }
}

/** The person's answer, or null when there is no one to ask or they closed the question. */
async function answerTo($: EngineInterface, ask: Ask): Promise<string | null> {
  return $.ui.ask(ask.question, { options: ask.options, header: 'Khala' }).then(
    said => said,
    () => null,
  )
}

/** Did the answer approve? null: it decided nothing. Text the plugin did not ask for approves nothing. */
export function decisionOf(ask: Pick<Ask, 'options' | 'approve' | 'deny'>, said: string | null): { isApproved: boolean; reason?: string } | null {
  if (said === null) return null
  if (said === ask.deny) return { isApproved: false }
  if (ask.approve !== null) return said === ask.approve ? { isApproved: true } : null
  const reason = said.trim()
  return reason && !ask.options.includes(said) ? { isApproved: true, reason } : null
}

/** May this request go? Asks the person as many times as there are things to approve. */
async function admit($: EngineInterface, request: Request): Promise<Verdict> {
  await flush($)
  for (let asked = 0; asked <= MAX_QUESTIONS; asked += 1) {
    const verdict = await guard<Verdict>($, 'check', request)
    if (verdict.go || !verdict.ask) return verdict
    const decision = decisionOf(verdict.ask, await answerTo($, verdict.ask))
    if (!decision) return verdict
    const { held, decisionId } = verdict.ask
    const decided = await guard<Verdict>($, 'decide', { ...request, held, decisionId, ...decision })
    if (!decided.go) return decided
  }
  throw new Error('quota: too many questions in one request')
}

/** The answer of a request that was not sent: the turn ends, and the session stays whole. */
export const pausedStep = (e: Pick<TurnStepInput, 'turnId' | 'index'>, answer: string): TurnStepResult => ({
  turnId: e.turnId,
  index: e.index,
  answer,
  toolUses: [],
  stopReason: 'end_turn',
  usage: null,
})

/** The guard reads a tool's name and file only: what it writes never leaves this module. */
function signsOf(toolUses: TurnStepResult['toolUses']) {
  return toolUses.map(({ name, input }) => {
    const { file_path, notebook_path } = (input ?? {}) as { file_path?: unknown; notebook_path?: unknown }
    return { name, input: { file_path, notebook_path } }
  })
}

/** Tells the guard this session has the module, before the prompt gets to `quota-prompt.js`, which stops at the caps where there is none. */
export async function greet($: EngineInterface) {
  await guard($, 'hello', await sessionOf($)).catch(() => undefined)
}

/** Keeps the text a turn starts with: it is what the person approves. */
export function notePrompt(turnId: string, text: string) {
  keep(prompts, turnId, text)
}

export function noteAgent(agentId: string | undefined, type: string) {
  if (agentId) keep(agentTypes, agentId, type)
}

/** The policy's model for a subagent, or undefined. Without it, the subagent starts as it would: its first request is still checked. */
export async function modelOfAgent($: EngineInterface, e: Pick<AgentSpawnInput, 'fork' | 'subagentType'>): Promise<string | undefined> {
  if (e.fork) return undefined
  const { sessionId } = await sessionOf($)
  const { model } = await guard<{ model?: string }>($, 'route', { sessionId, agentType: e.subagentType }).catch((): { model?: string } => ({}))
  return model
}

/** Checks one request. @returns what to say instead of sending it, or the request to write down after its answer */
export async function holdStep($: EngineInterface, e: TurnStepInput): Promise<{ paused: string } | { request: Request }> {
  const request = await requestOf($, e)
  const { go, text = '', notice } = await admit($, request)
  if (notice) $.ui.toast(notice)
  return go ? { request } : { paused: text }
}

/** Writes down what a request spent. Never rejects: what could not be written goes before the next check. */
export async function noteStep($: EngineInterface, request: Request, answer: TurnStepResult) {
  const model = answer.usage?.model ?? request.model
  keep(models, request.agentId ?? MAIN, model)
  if (answer.usage) unrecorded.push({ ...request, recordId: recordId(), model, usage: answer.usage, toolUses: signsOf(answer.toolUses) })
  await flush($).catch(() => undefined)
}

/** Checks a summary of the conversation, as `holdStep` does. */
export async function holdCompact($: EngineInterface, e: Pick<SessionCompactInput, 'agentId'>): Promise<{ paused: string } | { request: Request }> {
  const agent = e.agentId === undefined ? {} : { agentId: e.agentId, agentType: await typeOf($, e.agentId) }
  const request: Request = { ...(await sessionOf($)), model: models.get(e.agentId ?? MAIN) ?? '', isCompact: true, ...agent }
  const { go, text = '' } = await admit($, request)
  return go ? { request } : { paused: text }
}

/** Writes down what a summary spent, as `noteStep` does. */
export async function noteCompact($: EngineInterface, request: Request, done: SessionCompactResult) {
  if ('usage' in done && done.usage) unrecorded.push({ ...request, recordId: recordId(), usage: done.usage })
  await flush($).catch(() => undefined)
}
