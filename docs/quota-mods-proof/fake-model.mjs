// A model that answers from this machine, for the proofs of the smart quota: no account, no cost.
import { createServer } from 'node:http'

export const text = (t) => ({ type: 'text', text: t })
export const tool = (name, input) => ({ type: 'tool_use', id: `toolu_${name}_1`, name, input })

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

export const REFUSAL_TEXT = 'refused on purpose'
const REFUSAL = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: REFUSAL_TEXT } })

export async function fakeModel(getFirst) {
  const requests = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) return res.writeHead(404).end('{}')
      const body = JSON.parse(raw)
      if (req.url.includes('count_tokens')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1000}')
      requests.push(body)
      // `null`: the model refuses the request.
      if (getFirst() === null) return res.writeHead(400, { 'content-type': 'application/json' }).end(REFUSAL)
      if (body.stream) return stream(res, body, reply(body, getFirst()))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [text('ok')], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }))
    })
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return { requests, url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) }
}
