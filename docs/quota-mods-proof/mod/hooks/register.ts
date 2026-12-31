import type { Register, TurnStepInput } from 'claude-code'

// Proof only, never installed with the plugin. The runner writes `scenario` before each run.
import { scenario } from './scenario'

const PAUSED = 'Paused: over the cap. Nothing was sent to the model.'

export const register: Register = (on) => {
  const answer = (e: Pick<TurnStepInput, 'turnId' | 'index'>) => ({
    turnId: e.turnId,
    index: e.index,
    answer: PAUSED,
    toolUses: [],
    stopReason: 'end_turn' as const,
    usage: null,
  })

  on('turn.step', async function* ($, e, next) {
    if (scenario === 'broken' || scenario === 'broken-guarded') throw new Error('proof: the cap check failed')
    const paused =
      scenario === 'pause' ||
      scenario === 'pause-steps-only' ||
      (scenario === 'pause-mid-turn' && e.index > 0) ||
      (scenario === 'pause-subagent' && e.agentId !== undefined)
    if (!paused) return yield* next(scenario === 'main-model' && e.index === 0 ? { ...e, model: 'claude-haiku-5-5' } : e)
    yield { kind: 'text', index: 0, text: PAUSED }
    return answer(e)
  }).catch(async function* (_$, e) {
    // `broken` shows what happens with no guard: the handler fails too, so the engine skips the hook, as it does with no `.catch`.
    if (scenario !== 'broken-guarded') throw new Error('proof: no guard')
    yield { kind: 'text', index: 0, text: PAUSED }
    return answer(e)
  })

  // Summing up the conversation asks the model outside `turn.step`: without this hook it goes past the pause.
  on('session.compact', ($, e, next) => {
    if (scenario === 'broken-compact') throw new Error('proof: the cap check failed')
    return scenario === 'pause' ? { skip: PAUSED } : next(e)
  }).catch(() => ({ skip: PAUSED }))

  on('agent.spawn', ($, e, next) => next(scenario === 'subagent-model' ? { ...e, model: 'claude-haiku-5-5' } : e))
}
