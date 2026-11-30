import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  apply,
  describeFold,
  describeSurface,
  dietStatePrompt,
  extractFacts,
  mechanicalDigest,
  mergeFacts,
  paperStatePrompt,
  parseFacts,
  renderDecisions,
  renderFacts,
  renderFactsBlock,
  resolveFold,
  telemetrySnapshot,
} from '../index.js'
import { planSacSpan, resolvePolicy, SAC_DEFAULTS } from '../lib/sac-policy.js'

/* -------------------------------------------------------------------------- */
/* stubs (same shape as adaptive.test.js)                                      */
/* -------------------------------------------------------------------------- */

function fakeCtx() {
  const listeners = new Map()
  const services = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    warns: [],
    streamed: [],
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(handler)
      return () => {}
    },
    get: (name) => services.get(name),
    provide: (name, value) => services.set(name, value),
    async dispatch(name, payload) {
      const chain = listeners.get(name) ?? []
      let index = 0
      const next = async () => (index >= chain.length ? 'done' : chain[index++](payload, next))
      return next()
    },
  }
  ctx.setReplies = (replies) => {
    ctx.llm = {
      async *stream(options) {
        ctx.streamed.push(options)
        const reply = replies.length > 1 ? replies.shift() : replies[0]
        if (reply.text.length > 0) yield { type: 'text-delta', text: reply.text }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: { kind: reply.finish ?? 'stop' } }
      },
    }
  }
  return ctx
}

function fakeSession(events) {
  const map = new Map(events.map((event) => [event.seq, event]))
  let next = Math.max(0, ...events.map((event) => event.seq)) + 100
  return {
    id: 'session-v140',
    surface: { nodes: events.map((event) => event.seq), replaceGeneration: 1 },
    eventAt: (seq) => map.get(seq),
    requestHeader: () => ({ config: { provider: 'agent-provider', model: 'agent-model' }, tools: [{ name: 'read' }] }),
    toolHistory: () => [],
    push(event) {
      map.set(event.seq, event)
      this.surface.nodes.push(event.seq)
    },
    appendCheckpoint(content) {
      const seq = (next += 1)
      map.set(seq, { seq, type: 'user/message', data: { role: 'user', id: `ck-${seq}`, source: { kind: 'compact-checkpoint' }, content } })
      return seq
    },
  }
}

const request = (seq, text, kind = 'user') => ({
  seq, type: 'user/message', data: { role: 'user', id: `u-${seq}`, source: { kind }, content: [{ type: 'text', text }] },
})
const call = (seq, args, name = 'bash') => ({
  seq, type: 'assistant/message',
  data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: `call-${seq}`, name, arguments: args }] } },
})
const result = (seq, text, id) => ({
  seq, type: 'tool/result', data: { message: { role: 'tool', toolCallId: id ?? `call-${seq - 1}`, content: [{ type: 'text', text }] } },
})
const checkpoint = (seq, text) => ({
  seq, type: 'user/message',
  data: { role: 'user', id: `ck-${seq}`, source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text }] },
})

/** Backend stub that also keeps what the summarize hook returned. */
function fakeBackend() {
  return {
    calls: [],
    results: [],
    async summarize() {
      return { summary: [{ type: 'text', text: 'base summary' }] }
    },
    async compactRegion(start, end, agent) {
      const nodes = agent.session.surface.nodes
      const first = nodes.indexOf(start)
      const last = nodes.lastIndexOf(nodes.includes(end) ? end : nodes.at(-1))
      this.calls.push({ start, end })
      const region = nodes.slice(first, last + 1).map((seq) => {
        const event = agent.session.eventAt(seq)
        return event.type === 'user/message' ? event.data : event.data.message
      })
      const summary = await this.summarize({ messages: region }, agent, undefined)
      this.results.push(summary)
      nodes.splice(first, last - first + 1, agent.session.appendCheckpoint(summary.summary))
      return { shadowedRange: { start, end } }
    },
  }
}

const signal = () => new AbortController().signal
const lastText = (options) => options.messages.at(-1).content[0].text
const checkpoints = (session) => session.surface.nodes.map((seq) => session.eventAt(seq))
  .filter((event) => event?.data?.source?.kind === 'compact-checkpoint').map((event) => event.data.content[0].text)

const NOISE = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa (12345 ms)\n'
/** A record of the memory test: three facts buried in log noise. */
const record = (i, inv, amount, flag) =>
  `record ${String(i).padStart(2, '0')} of 40 — processing log\ninvoice_id: ${inv}\namount: ${amount}\npriority_flag: ${flag}\n\n${NOISE.repeat(110)}`
/** What the DSH `read` tool really returns for a record: path/type/content tags and numbered lines. */
const readResult = (i, inv, amount, flag, dir = '/workspace/records') => {
  const lines = record(i, inv, amount, flag).split('\n').map((line, index) => `${index + 1}: ${line}`)
  return `<path>${dir}/rec_${String(i).padStart(2, '0')}.txt</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n\n(End of file - total ${lines.length} lines)\n</content>`
}

/* -------------------------------------------------------------------------- */
/* P0-a: the digest clip reaches the digest through the hook chain            */
/* -------------------------------------------------------------------------- */

test('P0-a: a shrunk digest clip reaches the digest through describeFold → resolveFold → summarize', async () => {
  const ctx = fakeCtx()
  ctx.setReplies([{ text: 'NEVER USED' }])
  const backend = fakeBackend()
  ctx.provide('compaction', backend)
  apply(ctx, {
    minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', foldTrigger: 'size', foldAboveTokens: 5000, foldBelowTokens: 1000,
    mechanicalFoldMaxTokens: 4000, mechanicalSegments: 'frozen', digestShrinkToBudget: true, digestResultChars: 2000, digestMaxChars: 3000,
    keepLastObservation: false, actionsPerCompaction: 1,
  })
  const events = [request(1, 'first: read every record')]
  let seq = 2
  for (let i = 0; i < 12; i += 1) {
    events.push(call(seq, { file_path: `rec_${i}.txt` }, 'read'))
    events.push(result(seq + 1, `record ${i}\ninvoice_id: INV-${200000 + i}\namount: ${i}.00\npriority_flag: yes\n${NOISE.repeat(400)}`))
    seq += 2
  }
  const session = fakeSession(events)
  const agent = { session, inbox: { nextStep: [{ role: 'user', content: [{ type: 'text', text: 'second: answer' }], source: { kind: 'user' } }] } }
  await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
  assert.equal(ctx.streamed.length, 0, 'no model call')
  assert.equal(backend.calls.length, 1, 'the finished turn folds as a digest')
  const foldResult = backend.results[0]
  assert.equal(foldResult.mechanical, true)
  const text = checkpoints(session)[0]
  // Every result keeps its head: before the fix the clip never reached the digest,
  // the digest outgrew its budget and the oldest lines were dropped.
  for (let i = 0; i < 12; i += 1) assert.match(text, new RegExp(`INV-${200000 + i}`), `record ${i} kept`)
  assert.ok(text.length <= 4000 * 3.5 + 400, `digest ${text.length} chars inside the budget`)
  // The decision trail is written into the fold's raw output, never onto the surface.
  assert.doesNotMatch(text, /sac-decisions/)
  assert.match(foldResult.rawOutput.at(-1).text, /\[sac-decisions step req≈\d+≥\d+ frozen:mechanical/)
  assert.equal(telemetrySnapshot(agent).mechanicalFolds, 1)
})

/* -------------------------------------------------------------------------- */
/* P0-b: mechanical first                                                     */
/* -------------------------------------------------------------------------- */

test('P0-b: mechanicalFirst takes the free digest of the finished turn before a model recap of the working state', async () => {
  const run = async (mechanicalFirst) => {
    const ctx = fakeCtx()
    ctx.setReplies([{ text: `1. Exact values\n2. State\n${'x'.repeat(300)}` }])
    const backend = fakeBackend()
    ctx.provide('compaction', backend)
    apply(ctx, {
      minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', stateMaxWords: 0, foldTrigger: 'size', foldAboveTokens: 3000, foldBelowTokens: 1500,
      recapMaxRatio: 0.6, mechanicalFoldMaxTokens: 4000, mechanicalSegments: 'frozen', digestResultChars: 2000, digestShrinkToBudget: true,
      mechanicalFirst, keepLastObservation: false, actionsPerCompaction: 1, maxFoldsPerStep: 3,
    })
    const events = [request(1, 'first: read rec_01..rec_04')]
    let seq = 2
    for (let i = 1; i <= 4; i += 1) {
      events.push(call(seq, { file_path: `rec_0${i}.txt` }, 'read'))
      events.push(result(seq + 1, record(i, `INV-${300000 + i}`, `${i}.00`, 'no')))
      seq += 2
    }
    events.push(reply(events.at(-1).seq + 1, 'done with the first four'))
    events.push(request(events.at(-1).seq + 1, 'second: read rec_05..rec_08'))
    seq = events.at(-1).seq + 1
    for (let i = 5; i <= 8; i += 1) {
      events.push(call(seq, { file_path: `rec_0${i}.txt` }, 'read'))
      events.push(result(seq + 1, record(i, `INV-${300000 + i}`, `${i}.00`, 'yes')))
      seq += 2
    }
    const session = fakeSession(events)
    const agent = { session }
    await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
    return { backend, streamed: ctx.streamed.length, telemetry: telemetrySnapshot(agent), text: checkpoints(session) }
  }
  const plain = await run(false)
  assert.equal(plain.backend.results[0].mechanical, undefined, 'without the switch the first fold is the model recap of the working state')
  assert.equal(plain.streamed, 1)
  const first = await run(true)
  assert.equal(first.backend.results[0].mechanical, true, 'the finished turn is digested first, for free')
  assert.match(first.text[0], /\[SAC ACTION DIGEST\]/)
  assert.match(first.text[0], /INV-300001/)
  assert.equal(first.telemetry.firstFreeFolds, 1)
  assert.ok(first.telemetry.mechanicalFolds >= 1)
})

const reply = (seq, text) => ({
  seq, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
})

/* -------------------------------------------------------------------------- */
/* P1: fact table                                                             */
/* -------------------------------------------------------------------------- */

test('P1: extractFacts takes the exact header fields of a record and no log noise', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: { file_path: '/tmp/x/rec_01.txt' } }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: record(1, 'INV-138683', '2966.80', 'no') }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'read', arguments: { file_path: 'rec_02.txt' } }] },
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: record(2, 'INV-381309', '2709.11', 'yes') }] },
  ]
  const facts = extractFacts(messages, resolvePolicy({ factTable: true }))
  assert.deepEqual(facts, [
    { source: 'rec_01.txt', key: 'invoice_id', value: 'INV-138683' },
    { source: 'rec_01.txt', key: 'amount', value: '2966.80' },
    { source: 'rec_01.txt', key: 'priority_flag', value: 'no' },
    { source: 'rec_02.txt', key: 'invoice_id', value: 'INV-381309' },
    { source: 'rec_02.txt', key: 'amount', value: '2709.11' },
    { source: 'rec_02.txt', key: 'priority_flag', value: 'yes' },
  ])
})

test('P1: extractFacts keeps JSON pairs and identifiers, and drops prose and noise keys', () => {
  const messages = [
    { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: JSON.stringify({ status: 'ok', invoice_id: 'INV-777', amount: 12.5, flag: true, note: 'this is a long explanatory note that goes on and on and on' }) }] },
    { role: 'tool', toolCallId: 'd', content: [{ type: 'text', text: 'Created PR-1234 for branch feature/x\nThe commit was pushed successfully to the remote repository.\nWarning: deprecated\n todo: fix later\n' }] },
    { role: 'tool', toolCallId: 'e', content: [{ type: 'text', text: 'record 1 of 80 — processing log\ninvoice_id: INV-138683\namount: 2966.80\npriority_flag: no\n\nalpha bravo (123 ms)\ncharlie delta echo foxtrot (45 ms)\n' }] },
    { role: 'tool', toolCallId: 'f', content: [{ type: 'text', text: 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike (123 ms)\n' }] },
  ]
  const facts = extractFacts(messages, resolvePolicy({ factTable: true }))
  assert.deepEqual(facts.map((f) => `${f.key}=${f.value}`), [
    'status=ok', 'invoice_id=INV-777', 'amount=12.5', 'flag=true',
    'id=PR-1234',
    'invoice_id=INV-138683', 'amount=2966.80', 'priority_flag=no',
  ])
})

test('P1: the table is append-only, deduplicated, and evicts its oldest sources past the budget; parse/render round-trip', () => {
  const state = {}
  const policy = resolvePolicy({ factTable: true, factMax: 10, factBudgetTokens: 0 })
  const read = (id, file, text) => [
    { role: 'assistant', content: [{ type: 'tool-call', id, name: 'read', arguments: { file_path: file } }] },
    { role: 'tool', toolCallId: id, content: [{ type: 'text', text }] },
  ]
  const fresh = extractFacts(read('c', 'rec_01.txt', record(1, 'INV-1', '1.00', 'no')), policy)
  assert.equal(mergeFacts(state, fresh, policy), 3)
  assert.equal(mergeFacts(state, fresh, policy), 0, 'the same facts are not appended twice')
  const more = extractFacts(read('d', 'rec_02.txt', record(2, 'INV-2', '2.00', 'yes')), policy)
  assert.equal(mergeFacts(state, more, policy), 3)
  assert.equal(renderFacts(state.facts), 'rec_01.txt: invoice_id=INV-1 amount=1.00 priority_flag=no\nrec_02.txt: invoice_id=INV-2 amount=2.00 priority_flag=yes')
  // The budget in tokens bounds the rendered table; the oldest facts leave first.
  const tight = resolvePolicy({ factTable: true, factBudgetTokens: 30 })
  mergeFacts(state, [], tight)
  const trimmed = renderFacts(state.facts)
  assert.ok(trimmed.length <= 30 * 3.5, trimmed)
  assert.doesNotMatch(trimmed, /invoice_id=INV-1/, 'the oldest fact left first')
  assert.match(trimmed, /INV-2/)
  assert.equal(state.facts.length, 5)
  // A checkpoint carries the block; it reads back as the same facts.
  const block = renderFactsBlock([{ source: 'rec_01.txt', key: 'invoice_id', value: 'INV-9' }, { source: 'rec_01.txt', key: 'amount', value: '9.00' }])
  assert.match(block, /^\[SAC FACTS\]\nExact values the harness recorded/)
  assert.deepEqual(parseFacts(`preamble\n\n${block}\n\n1. State`), [
    { source: 'rec_01.txt', key: 'invoice_id', value: 'INV-9' }, { source: 'rec_01.txt', key: 'amount', value: '9.00' },
  ])
  assert.deepEqual(parseFacts('no table here'), [])
})

test('P1: the live `read` format (numbered lines, tags, JSON-string arguments) yields the three facts per record', () => {
  const messages = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: JSON.stringify({ file_path: '/workspace/records/rec_01.txt' }) }] },
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: readResult(1, 'INV-138683', '2966.80', 'no') }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: 'read', arguments: JSON.stringify({ file_path: '/workspace/records/rec_02.txt' }) }] },
    { role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: readResult(2, 'INV-381309', '2709.11', 'yes') }] },
  ]
  assert.deepEqual(extractFacts(messages, resolvePolicy({ factTable: true })), [
    { source: 'rec_01.txt', key: 'invoice_id', value: 'INV-138683' },
    { source: 'rec_01.txt', key: 'amount', value: '2966.80' },
    { source: 'rec_01.txt', key: 'priority_flag', value: 'no' },
    { source: 'rec_02.txt', key: 'invoice_id', value: 'INV-381309' },
    { source: 'rec_02.txt', key: 'amount', value: '2709.11' },
    { source: 'rec_02.txt', key: 'priority_flag', value: 'yes' },
  ])
})

test('P1: through the hook the checkpoint carries the harness table, which grows across folds; the recap is told not to copy it', async () => {
  const ctx = fakeCtx()
  ctx.setReplies([{ text: '1. Exact values\nPartial sum 6.00\n2. State\nRead 1-2; next rec_03.' }])
  const backend = fakeBackend()
  ctx.provide('compaction', backend)
  // Each record is ~3.6K tokens (12.7K characters): three reads stay under a 12K mark, four cross it.
  apply(ctx, {
    minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', stateMaxWords: 0, foldTrigger: 'size', foldAboveTokens: 12000, foldBelowTokens: 5000,
    recapMaxRatio: 0.6, keepLastObservation: false, actionsPerCompaction: 1, factTable: true, recapDiet: true,
  })
  let seq = 2
  const session = fakeSession([request(1, 'read all records and answer')])
  const read = async (i, inv, amount, flag) => {
    session.push(call(seq, JSON.stringify({ file_path: `/workspace/records/rec_${String(i).padStart(2, '0')}.txt` }), 'read'))
    session.push(result(seq + 1, readResult(i, inv, amount, flag)))
    seq += 2
    await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
  }
  const agent = { session }
  await read(1, 'INV-138683', '2966.80', 'no')
  await read(2, 'INV-381309', '2709.11', 'yes')
  await read(3, 'INV-733556', '254.78', 'yes')
  assert.equal(backend.calls.length, 0, 'under the mark nothing folds')
  await read(4, 'INV-102374', '4522.44', 'yes')
  assert.equal(backend.calls.length, 1, 'over the mark: one fold')
  const first = checkpoints(session)[0]
  assert.match(first, /\[SAC FACTS\]\nExact values the harness recorded from tool outputs, verbatim and append-only/)
  assert.match(first, /rec_01\.txt: invoice_id=INV-138683 amount=2966\.80 priority_flag=no/)
  assert.match(first, /rec_02\.txt: invoice_id=INV-381309 amount=2709\.11 priority_flag=yes/)
  assert.match(first, /rec_03\.txt: invoice_id=INV-733556 amount=254\.78 priority_flag=yes/)
  assert.match(first, /rec_04\.txt: invoice_id=INV-102374 amount=4522\.44 priority_flag=yes/, 'every folded read is in the table')
  // The recap request showed the diet instruction with the table notice, and the
  // table as it will be after this fold (so the model need not copy any value).
  const instruction = lastText(ctx.streamed[0])
  assert.match(instruction, /do not restate it/)
  assert.match(instruction, /\[SAC FACTS\] block above lists the exact values/)
  assert.doesNotMatch(instruction, /1\. Objective -/)
  assert.match(instruction, /do not repeat any of them in the recap\.\n\n\[SAC FACTS\]/)
  assert.match(instruction, /rec_03\.txt: invoice_id=INV-733556 amount=254\.78 priority_flag=yes/, 'the newly extracted facts are in the request')
  // Second fold (the numbered lines make the live format a little longer, so it
  // comes one read earlier): the table carries the earlier facts forward.
  await read(5, 'INV-834244', '322.27', 'no')
  await read(6, 'INV-114483', '1750.03', 'yes')
  await read(7, 'INV-891827', '1341.24', 'yes')
  await read(8, 'INV-527177', '4238.23', 'yes')
  assert.ok(backend.calls.length >= 2, 'the growing working state folds again')
  const second = checkpoints(session).at(-1)
  for (const inv of ['INV-138683', 'INV-381309', 'INV-733556', 'INV-102374', 'INV-834244', 'INV-114483', 'INV-891827']) assert.match(second, new RegExp(inv))
  assert.equal((second.match(/\[SAC FACTS\]/g) ?? []).length, 1, 'one table block, never nested')
  assert.equal(parseFacts(second).length, telemetrySnapshot(agent).factExtractions, 'every extracted fact is on the table (3 per record)')
  assert.equal(parseFacts(second).length % 3, 0)
  // A read after the fold stays raw on the surface until the next fold takes it.
  await read(9, 'INV-531171', '890.85', 'no')
  await read(10, 'INV-545946', '4293.17', 'no')
  await read(11, 'INV-649467', '4576.46', 'no')
  await read(12, 'INV-891827', '1341.24', 'yes')
  assert.ok(backend.calls.length >= 3)
  const third = checkpoints(session).at(-1)
  for (const inv of ['INV-138683', 'INV-527177', 'INV-531171', 'INV-545946']) assert.match(third, new RegExp(inv))
  assert.equal((third.match(/\[SAC FACTS\]/g) ?? []).length, 1)
  // Three facts per folded record; a record read after the last fold is still raw.
  const telemetry = telemetrySnapshot(agent)
  const folded = parseFacts(third).length / 3
  assert.ok(folded >= 10 && folded <= 12, `${folded} records in the table`)
  assert.equal(telemetry.factExtractions, folded * 3)
  assert.equal(telemetry.factLines, folded * 3)
  // The table survives a restart: it reads back from the checkpoint.
  assert.equal(parseFacts(third).length, folded * 3)
})

test('P1: a mechanical digest renders the whole table in front of the digest instead of carrying the old block', async () => {
  const ctx = fakeCtx()
  ctx.setReplies([{ text: 'NEVER USED' }])
  const backend = fakeBackend()
  ctx.provide('compaction', backend)
  apply(ctx, {
    minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', mechanicalFoldMaxTokens: 4000, mechanicalSegments: 'frozen', digestResultChars: 2000,
    factTable: true, keepLastObservation: false, actionsPerCompaction: 1,
  })
  // The surface: [first request][read rec_01][checkpoint with a table for rec_00][read rec_02][second request]
  const session = fakeSession([
    request(1, 'first'), call(2, { file_path: 'rec_00.txt' }, 'read'), result(3, record(0, 'INV-0', '0.50', 'no')),
    checkpoint(4, `${renderFactsBlock([{ source: 'rec_00.txt', key: 'invoice_id', value: 'INV-0' }])}\n\nearlier recap`),
    call(5, { file_path: 'rec_02.txt' }, 'read'), result(6, record(2, 'INV-381309', '2709.11', 'yes')),
    request(7, 'second'),
  ])
  const agent = { session, inbox: { nextStep: [{ role: 'user', content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } }] } }
  await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
  assert.equal(backend.results[0].mechanical, true)
  const text = checkpoints(session).at(-1)
  assert.equal((text.match(/\[SAC FACTS\]/g) ?? []).length, 1)
  assert.match(text, /rec_00\.txt: invoice_id=INV-0/)
  assert.match(text, /rec_02\.txt: invoice_id=INV-381309 amount=2709\.11 priority_flag=yes/)
  // A carried digest is merged into the new one: one header, never one per carry (1.3.0 duplicated it).
  assert.equal((text.match(/Earlier steps, recorded by the harness/g) ?? []).length, 1)
  assert.equal((text.match(/\[SAC ACTION DIGEST\]/g) ?? []).length, 1)
})

/* -------------------------------------------------------------------------- */
/* R: recap diet                                                              */
/* -------------------------------------------------------------------------- */

test('recap diet: the working-state recap drops the sections the pinned request already covers', () => {
  const paper = paperStatePrompt({ anchored: true, maxWords: 400, carryFacts: true })
  const diet = paperStatePrompt({ anchored: true, maxWords: 400, carryFacts: true, diet: true })
  assert.match(paper, /1\. Objective -/)
  assert.match(paper, /7\. Output contract -/)
  assert.doesNotMatch(diet, /1\. Objective -/)
  assert.doesNotMatch(diet, /7\. Output contract -/)
  assert.match(diet, /do not restate it, its output format or the environment/)
  assert.match(diet, /under 400 words/)
  assert.match(diet, /carry its exact values forward in full/)
  assert.match(dietStatePrompt({ anchored: false }), /do not restate it\./)
  assert.doesNotMatch(dietStatePrompt({ factTable: true }), /one per line in the form `source: key = value`/)
  assert.match(dietStatePrompt({ factTable: true }), /do not copy those values into the recap/)
})

test('policy: the 1.4.0 keys resolve and default to off (1.3.0 behaviour unchanged)', () => {
  const off = resolvePolicy({})
  assert.equal(off.mechanicalFirst, false)
  assert.equal(off.recapDiet, false)
  assert.equal(off.factTable, false)
  assert.equal(off.factPerResult, SAC_DEFAULTS.factPerResult)
  const on = resolvePolicy({ mechanicalFirst: 'yes', recapDiet: true, factTable: true, factChars: 1, factMax: 999999999, factBudgetTokens: -5 })
  assert.equal(on.mechanicalFirst, false, 'only the boolean true switches a mechanism on')
  assert.equal(on.recapDiet, true)
  assert.equal(on.factTable, true)
  assert.equal(on.factChars, 40)
  assert.equal(on.factMax, 10_000)
  assert.equal(on.factBudgetTokens, 0)
})

/* -------------------------------------------------------------------------- */
/* P0-c: decision trail                                                       */
/* -------------------------------------------------------------------------- */

test('decision trail renders request size against the mark and the planned fold', () => {
  const nodes = [{ seq: 1, type: 'user/message', sourceKind: 'user', text: 'read', toolCallCount: 0, textChars: 300 }]
  nodes.push({ seq: 2, type: 'assistant/message', toolCallCount: 1, textChars: 100 })
  nodes.push({ seq: 3, type: 'tool/result', textChars: 7000 })
  const policy = resolvePolicy({ minSpanChars: 0, minSpanTokens: 0, foldTrigger: 'size', foldAboveTokens: 2000, foldBelowTokens: 1000, recapMaxRatio: 0.6 })
  const span = planSacSpan(nodes, policy, { requestTokens: 2100 })
  assert.equal(span.kind, 'active')
  const fold = describeFold(nodes, span)
  assert.equal(fold.startSeq, 2)
  assert.equal(fold.endSeq, 3)
  assert.equal(resolveFold({ pendingFold: fold }, { messages: [] }, {}, policy).kind, 'active')
  assert.equal(renderDecisions([
    { request: 1500, above: 2000, action: 'none', tokens: 0 },
    { request: 2100, above: 2000, action: 'active:llm', tokens: 2000 },
  ]), 'step req≈1500<2000 none | step req≈2100≥2000 active:llm ~2000t')
  assert.equal(renderDecisions([]), '')
  assert.equal(renderDecisions(undefined), '')
})

/* -------------------------------------------------------------------------- */
/* Round 2 (from the r1 trial that lost half its table): digest fallback       */
/* -------------------------------------------------------------------------- */

test('recap fallback: two cut-off attempts give a harness digest with every value, not a partial recap', async () => {
  const run = async (recapFallbackDigest) => {
    const ctx = fakeCtx()
    // A thinking model spending the output cap on reasoning: both attempts stop at the cap with a short text.
    ctx.setReplies([
      { text: '## Exact values\nrec_01.txt: invoice_id = INV-138683', finish: 'max-tokens' },
      { text: '## Exact values\nrec_01.txt: invoice_id = INV-138683\nrec_02.txt: invoice_id = INV-381309', finish: 'max-tokens' },
    ])
    const backend = fakeBackend()
    ctx.provide('compaction', backend)
    apply(ctx, {
      minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', foldTrigger: 'size', foldAboveTokens: 11000, foldBelowTokens: 5000,
      recapMaxRatio: 0.6, keepLastObservation: false, actionsPerCompaction: 1, recapDiet: true, recapFallbackDigest,
    })
    let seq = 2
    const session = fakeSession([request(1, 'read all records and answer')])
    const agent = { session }
    for (let i = 1; i <= 4; i += 1) {
      session.push(call(seq, { file_path: `rec_0${i}.txt` }, 'read'))
      session.push(result(seq + 1, record(i, `INV-${400000 + i}`, `${i}.00`, 'no')))
      seq += 2
    }
    await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
    return { ctx, backend, text: checkpoints(session).at(-1), telemetry: telemetrySnapshot(agent) }
  }
  const legacy = await run(false)
  assert.equal(legacy.ctx.streamed.length, 2, 'both attempts were made')
  assert.match(legacy.text, /rec_01\.txt: invoice_id = INV-138683/, '1.3.0 keeps the longer partial recap (its unfinished last line dropped)')
  assert.doesNotMatch(legacy.text, /INV-400003/, '… which lost records 3 and 4')
  assert.equal(legacy.telemetry.truncatedRecaps, 1)
  const fixed = await run(true)
  assert.equal(fixed.ctx.streamed.length, 2)
  assert.equal(fixed.backend.results[0].fallbackDigest, true)
  for (let i = 1; i <= 4; i += 1) assert.match(fixed.text, new RegExp(`INV-${400000 + i}`), `record ${i} kept by the digest`)
  assert.match(fixed.text, /\[SAC ACTION DIGEST\]/)
  assert.equal(fixed.telemetry.fallbackDigests, 1)
  assert.equal(fixed.telemetry.truncatedRecaps, 0)
  assert.match(fixed.backend.results[0].rawOutput[1].text, /fallback: harness digest/)
})

/* -------------------------------------------------------------------------- */
/* Round 5 (from the real-session shadow replay: 18–41K-token observations     */
/* held requests over the ceiling): oversized observations fold               */
/* -------------------------------------------------------------------------- */

test('oversized observation: the newest result above the cap folds as a harness digest instead of staying raw', () => {
  const huge = 'x'.repeat(30_000) // ≈ 8.6K tokens
  const nodes = [
    { seq: 1, type: 'user/message', sourceKind: 'user', text: 'read the file', toolCallCount: 0, textChars: 60 },
    { seq: 2, type: 'assistant/message', toolCallCount: 1, textChars: 80 },
    { seq: 3, type: 'tool/result', textChars: huge.length },
  ]
  const base = { ...LOOSE_LIKE, foldTrigger: 'size', foldAboveTokens: 27000, foldBelowTokens: 20000, recapMaxRatio: 0.6,
    mechanicalFoldMaxTokens: 4000, mechanicalSegments: 'frozen', keepLastObservation: true }
  // Under the mark nothing folds: the agent sees the observation in full while the request fits.
  assert.equal(planSacSpan(nodes, { ...base, keepLastObservationMaxTokens: 6000 }, { requestTokens: 9000 }), null)
  // Over the mark, 1.3.0 (cap 0) hands the oversized observation to a model recap — which would only
  // see a trimmed copy of it (trimObservationOver) …
  const legacy = planSacSpan(nodes, { ...base, keepLastObservationMaxTokens: 0 }, { requestTokens: 28_000 })
  assert.equal(legacy?.mechanical, false)
  // … while with the cap the harness writes the fold: head and facts stay, the bulk leaves.
  const span = planSacSpan(nodes, { ...base, keepLastObservationMaxTokens: 6000 }, { requestTokens: 28_000 })
  assert.notEqual(span, null)
  assert.equal(span.endIndex, 2, 'the huge result is inside the span')
  assert.equal(span.mechanical, true, 'a recap would only see a trimmed copy; the harness writes this fold')
  assert.equal(span.startIndex, 1)
  // A normal-sized newest observation is still the one kept raw.
  const small = planSacSpan([
    ...nodes.slice(0, 2), { seq: 3, type: 'tool/result', textChars: huge.length },
    { seq: 4, type: 'assistant/message', toolCallCount: 1, textChars: 80 }, { seq: 5, type: 'tool/result', textChars: 2000 },
  ], { ...base, keepLastObservationMaxTokens: 6000 }, { requestTokens: 28_000 })
  assert.equal(small?.endIndex, 2, 'the newest (small) observation stays raw; the earlier action (with its huge result) folds')
  assert.equal(small?.mechanical, true, 'and because that earlier result is oversized, the harness writes the fold')
})

test('oversized observation through the hook: the request after the fold carries the head and the facts, not the bulk', async () => {
  const ctx = fakeCtx()
  ctx.setReplies([{ text: 'NEVER USED' }])
  const backend = fakeBackend()
  ctx.provide('compaction', backend)
  apply(ctx, {
    minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', foldTrigger: 'size', foldAboveTokens: 27000, foldBelowTokens: 20000,
    recapMaxRatio: 0.6, keepLastObservation: true, keepLastObservationMaxTokens: 6000, actionsPerCompaction: 1,
    mechanicalFoldMaxTokens: 4000, mechanicalSegments: 'frozen', digestShrinkToBudget: true, digestResultChars: 2000, factTable: true,
  })
  // ≈ 29K tokens: with the fixed prompt this request is over the 27K mark the moment the result lands.
  const big = `invoice_id: INV-998877\namount: 4242.42\npriority_flag: yes\n${'log line alpha bravo charlie delta echo (1234 ms)\n'.repeat(2100)}`
  const session = fakeSession([
    request(1, 'read the big record and answer'),
    call(2, JSON.stringify({ file_path: '/d/rec_big.txt' }), 'read'),
    result(3, big),
  ])
  const agent = { session }
  await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
  assert.equal(ctx.streamed.length, 0, 'no model call')
  assert.equal(backend.results[0].mechanical, true)
  const text = checkpoints(session)[0]
  assert.match(text, /rec_big\.txt: invoice_id=INV-998877 amount=4242\.42 priority_flag=yes/, 'the facts of the big result are in the table')
  assert.match(text, /\[SAC ACTION DIGEST\]/)
  assert.ok(text.length < 6000, `the bulk left the surface (${text.length} chars)`)
  // A normal-sized newest observation is still kept raw (1.3.0 continuity).
  assert.equal(session.surface.nodes.length, 2, 'request + checkpoint: the huge result left the surface')
})

const LOOSE_LIKE = { minSpanChars: 0, minSpanTokens: 0, keepTrailingReply: true }

/* -------------------------------------------------------------------------- */
/* Round 6 (from the mt60 run with one process per turn): the table must       */
/* survive a process boundary                                                  */
/* -------------------------------------------------------------------------- */

test('fact table recovery: a new process (empty state) rebuilds the table from the checkpoints on the surface', async () => {
  const ctx = fakeCtx()
  ctx.setReplies([{ text: 'State: read rec_07–rec_08; next rec_09.' }])
  const backend = fakeBackend()
  ctx.provide('compaction', backend)
  apply(ctx, {
    minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', foldTrigger: 'size', foldAboveTokens: 11000, foldBelowTokens: 5000,
    recapMaxRatio: 0.6, keepLastObservation: false, actionsPerCompaction: 1, factTable: true, recapDiet: true,
  })
  // The surface a resumed session starts from: request, a checkpoint with six records in its table, then two fresh reads.
  const six = [1, 2, 3, 4, 5, 6].map((i) => ({ source: `rec_0${i}.txt`, key: 'invoice_id', value: `INV-${500000 + i}` }))
  for (let i = 1; i <= 6; i += 1) six.push({ source: `rec_0${i}.txt`, key: 'amount', value: `${i}.00` }, { source: `rec_0${i}.txt`, key: 'priority_flag', value: 'no' })
  const session = fakeSession([
    request(1, 'read all records and answer'),
    checkpoint(2, `This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background.\n\n<compacted-summary>\n${renderFactsBlock(six)}\n\nState: read rec_01–rec_06; next rec_07.\n</compacted-summary>`),
    call(3, JSON.stringify({ file_path: '/d/rec_07.txt' }), 'read'), result(4, readResult(7, 'INV-500007', '7.00', 'yes')),
    call(5, JSON.stringify({ file_path: '/d/rec_08.txt' }), 'read'), result(6, readResult(8, 'INV-500008', '8.00', 'no')),
    call(7, JSON.stringify({ file_path: '/d/rec_09.txt' }), 'read'), result(8, readResult(9, 'INV-500009', '9.00', 'no')),
  ])
  const agent = { session }
  await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
  assert.equal(backend.calls.length, 1, 'over the mark: one fold')
  const text = checkpoints(session).at(-1)
  for (let i = 1; i <= 9; i += 1) assert.match(text, new RegExp(`rec_0${i}\\.txt: invoice_id=INV-${500000 + i} amount=${i}\\.00`), `record ${i} in the table`)
  const telemetry = telemetrySnapshot(agent)
  assert.equal(telemetry.factsRecovered, 18, 'the six earlier records came back from the checkpoint, not from the span')
  assert.equal(telemetry.factLines, 27)
  assert.match(lastText(ctx.streamed[0]), /rec_06\.txt: invoice_id=INV-500006/, 'the recap request shows the rebuilt table')
})

/* -------------------------------------------------------------------------- */
/* Round 7: a non-thinking recap on routes that offer an `off` level            */
/* -------------------------------------------------------------------------- */

test('recapReasoning: the state update asks for the configured effort, and falls back for good when the route has no such level', async () => {
  const run = async (failsOnce) => {
    const ctx = fakeCtx()
    let calls = 0
    ctx.setReplies([{ text: 'State: read 1-4; next 5.' }])
    ctx.llm.stream = async function* (options) {
      calls += 1
      ctx.streamed.push(options)
      if (failsOnce && options.reasoningEffort === 'off' && calls === 1) {
        throw new Error('pi-ai provider "p" model "m" does not support reasoning effort "off" (UNSUPPORTED_REASONING_EFFORT)')
      }
      yield { type: 'text-delta', text: 'State: read 1-4; next 5.' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const backend = fakeBackend()
    ctx.provide('compaction', backend)
    apply(ctx, {
      minSpanChars: 0, minSpanTokens: 0, statePrompt: 'paper', foldTrigger: 'size', foldAboveTokens: 11000, foldBelowTokens: 5000,
      recapMaxRatio: 0.6, keepLastObservation: false, actionsPerCompaction: 1, factTable: true, recapDiet: true, recapReasoning: 'off',
    })
    let seq = 2
    const session = fakeSession([request(1, 'read all records and answer')])
    const agent = { session }
    const read = async (i) => {
      session.push(call(seq, JSON.stringify({ file_path: `/d/rec_0${i}.txt` }), 'read'))
      session.push(result(seq + 1, readResult(i, `INV-${600000 + i}`, `${i}.00`, 'no')))
      seq += 2
      await ctx.dispatch('agent/pre-step', { agent, signal: signal() })
    }
    for (let i = 1; i <= 4; i += 1) await read(i)
    for (let i = 5; i <= 11; i += 1) await read(i)
    return { ctx, backend, telemetry: telemetrySnapshot(agent), calls }
  }
  const ok = await run(false)
  assert.ok(ok.backend.calls.length >= 2, 'at least two folds')
  assert.ok(ok.ctx.streamed.every((options) => options.reasoningEffort === 'off'), 'every recap call asks for a non-thinking model')
  assert.equal(ok.telemetry.recapReasoningOff, ok.backend.calls.length)
  const fallback = await run(true)
  assert.equal(fallback.backend.calls.length, ok.backend.calls.length, 'the fold still happened after the route refused')
  assert.equal(fallback.ctx.streamed.length, fallback.backend.calls.length + 1, 'first fold: refused call + plain retry')
  assert.equal(fallback.ctx.streamed[0].reasoningEffort, 'off')
  assert.equal(fallback.ctx.streamed[1].reasoningEffort, undefined, 'the retry carries no effort')
  assert.equal(fallback.ctx.streamed[2].reasoningEffort, undefined, 'and the route default is used from then on')
  assert.equal(fallback.telemetry.recapReasoningOff, 0)
  // The default asks for nothing.
  const plain = resolvePolicy({})
  assert.equal(plain.recapReasoning, '')
  assert.equal(resolvePolicy({ recapReasoning: 'High' }).recapReasoning, '', 'only a bare lowercase level is accepted')
  assert.equal(resolvePolicy({ recapReasoning: 'off' }).recapReasoning, 'off')
})

/* -------------------------------------------------------------------------- */
/* Round 7b: content-aware request estimate                                    */
/* -------------------------------------------------------------------------- */

test('weighText: JSON and Chinese text are weighed at their real token density, prose as before', async () => {
  const { weighText } = await import('../index.js')
  const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(20) // 900 chars, no quotes
  assert.equal(weighText(prose, 3.5), prose.length)
  const json = JSON.stringify({ file_path: '/d/rec_01.txt', amount: 12.5, flag: true, note: 'x'.repeat(80) })
  assert.equal(weighText(json, 3.5), Math.round(json.length * 1.4), 'JSON ≈ 2.5 chars/token')
  const chinese = '这是一段中文说明，用来测试按字符密度加权的估算器是否正确工作。'.repeat(10)
  assert.equal(weighText(chinese, 3.5), Math.round(chinese.length * (3.5 / 1.6)), 'Chinese ≈ 1.6 chars/token')
  assert.equal(weighText('', 3.5), 0)
  // The planner sees the corrected weight: a tool-call argument block counts heavier than its characters.
  const session = fakeSession([request(1, 'x'), call(2, { file_path: '/d/rec_01.txt', amount: 12.5 }, 'read'), result(3, json)])
  const nodes = describeSurface(session, resolvePolicy({}))
  assert.ok(nodes[1].textChars > JSON.stringify({ file_path: '/d/rec_01.txt', amount: 12.5 }).length)
  assert.equal(nodes[2].textChars, weighText(json, 3.5))
})
