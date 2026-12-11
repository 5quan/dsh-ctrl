import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Dev', instructions: '', createdAt: 2 },
    p1: { id: 'p1', sessionId: 'p1', name: 'Diary', role: 'Private', private: true, instructions: '', createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function createFakeMemory({
  date = '2026-11-24',
  pending = [],
  highlights = null,
  diffDays = 1,
  rolloverAlerts = [],
} = {}) {
  let deliveredDate = null
  const confirmCalls = []
  const markCalls = []
  const commitments = []
  const service = {
    getCurrentLogicalDate: () => date,
    getMorningBriefing: (opts = {}) => {
      const excluded = new Set(Array.isArray(opts?.excludeProducers) ? opts.excludeProducers : [])
      const filteredPending = pending.filter(item => !(item.target === 'note' && excluded.has(item.producer)))
      const hasContent = Boolean((highlights && highlights.hasContent) || filteredPending.length > 0 || rolloverAlerts.length > 0)
      const sec = []
      if (highlights) {
        const yHeading = diffDays > 1
          ? `### 最近日报亮点（2026-11-23 · ${diffDays} 天前）`
          : '### 昨日日报亮点（2026-11-23）'
        sec.push(yHeading, ...(highlights.decisions ?? []), ...(highlights.lessons ?? []), ...(highlights.openQuestions ?? []))
      }
      if (rolloverAlerts.length > 0) {
        sec.push('### 待补跑 / 异常日结提醒', ...rolloverAlerts.map(a => `- [${a.logicalDate}] ${a.status}`))
      }
      if (filteredPending.length > 0) {
        sec.push('### 待确认记忆缓冲区', ...filteredPending.map(item => `- [待确认] \`${item.id}\` ${item.content}`))
      }
      const sectionsMarkdown = sec.join('\n')
      return {
        date,
        scope: 'default',
        hasContent,
        alreadyDelivered: deliveredDate === date,
        yesterday: highlights
          ? { date: '2026-11-23', diffDays, path: 'journals/2026-11-23.md', highlights }
          : null,
        rolloverAlerts,
        buffer: {
          pending: filteredPending,
          approved: [],
          totalPending: filteredPending.length,
          totalApproved: 0,
        },
        sectionsMarkdown,
        markdown: sectionsMarkdown ? `# ${date} 每日记忆晨报\n\n${sectionsMarkdown}` : 'memory markdown',
      }
    },
    markBriefingDelivered: (opts = {}) => {
      deliveredDate = opts.date ?? date
      markCalls.push(opts)
      return { ok: true, date: deliveredDate }
    },
    confirmBufferItems: async (opts = {}) => {
      confirmCalls.push(opts)
      return {
        ok: true,
        scope: opts.scope ?? 'default',
        approved: opts.approveIds ?? [],
        rejected: opts.rejectIds ?? [],
        settlement: opts.settleNow ? { profile: { committed: opts.approveIds ?? [] } } : null,
      }
    },
    listCommitments: () => commitments.filter(c => c.status === 'open'),
    upsertCommitment: (input = {}) => {
      const item = {
        id: `cmt_${commitments.length + 1}`,
        owner: input.owner ?? 'user',
        summary: input.summary ?? '',
        dueDate: input.dueDate ?? null,
        urgency: 'open',
        status: 'open',
      }
      commitments.push(item)
      return { ok: true, item, duplicate: false }
    },
    updateCommitmentStatus: (ids = [], status = 'done') => {
      const updated = []
      const notFound = []
      for (const id of ids) {
        const hit = commitments.find(c => c.id === id)
        if (!hit) { notFound.push(id); continue }
        hit.status = status
        updated.push(id)
      }
      return { updated, notFound }
    },
  }
  return { service, confirmCalls, markCalls, commitments, isDelivered: () => deliveredDate === date }
}

function startTeam(t, { services, memory = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-briefing-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home, memory })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const tool = name => rt.teamTools.find(item => item.name === name)
  const run = (name, args, botId) => tool(name).execute(args, { agent: { id: botId } })
  const preStepListener = () => ctx.listeners.get('agent/pre-step').find(fn => String(fn).includes('BRIEFING_SOURCE_KIND'))
  return { home, ctx, rt, run, preStepListener }
}

function runPipeline(middlewares, payload, finalDecision) {
  const dispatch = index => {
    if (index >= middlewares.length) return Promise.resolve(finalDecision())
    return Promise.resolve(middlewares[index](payload, () => dispatch(index + 1)))
  }
  return dispatch(0)
}

test('getUnifiedBriefing merges dsh-memory highlights/buffer with due, waiting_user, and review tickets', async (t) => {
  const mem = createFakeMemory({
    date: '2026-11-24',
    highlights: {
      hasContent: true,
      decisions: ['Use ctrl/ namespace'],
      lessons: ['Skip LLM writeNote on rollover'],
      openQuestions: ['Wire Worker executor'],
      happened: [],
    },
    pending: [
      { id: 'buf_01', logical_date: '2026-11-23', source_type: 'correction', target: 'profile', content: 'Prefer concise reports' },
    ],
  })

  const { run, rt } = startTeam(t, { services: { dshMemory: mem.service } })
  await run('ticket_create', { title: 'Due Today', goal: 'Ship P0', deadline: '2026-11-24T12:00:00.000Z' }, 'm1')
  await run('ticket_create', { title: 'Needs Approval', goal: 'Prod deploy', status: 'waiting_user', waiting_on: 'user' }, 'm1')
  await run('ticket_create', { title: 'Needs Review', goal: 'Verify patch', status: 'review', next_step: 'Run checks' }, 'm1')
  await run('ticket_create', { title: 'Background Task', goal: 'Normal work', status: 'open' }, 'm1')
  await run('ticket_create', { title: 'Private Secret', goal: 'Hidden' }, 'p1')

  const unified = rt.ctrlBriefing.getUnifiedBriefing({ botId: 'm1', date: '2026-11-24', now: Date.parse('2026-11-24T09:00:00.000Z') })
  assert.equal(unified.hasContent, true)
  assert.equal(unified.alreadyDelivered, false)
  assert.equal(unified.tickets.due.length, 1)
  assert.equal(unified.tickets.waitingUser.length, 1)
  assert.equal(unified.tickets.review.length, 1)
  assert.equal(unified.tickets.otherActiveCount, 1)
  assert.match(unified.markdown, /Use ctrl\/ namespace/)
  assert.match(unified.markdown, /buf_01/)
  assert.match(unified.markdown, /Due Today/)
  assert.match(unified.markdown, /Needs Approval/)
  assert.match(unified.markdown, /Needs Review/)
  assert.match(unified.markdown, /另有 1 条进行中\/待办工单/)
  assert.doesNotMatch(unified.markdown, /Private Secret/)
})

test('agent/pre-step deduplicates against dsh-memory in both load orders and keeps user prompt last', async (t) => {
  for (const ctrlFirst of [true, false]) {
    const mem = createFakeMemory({
      date: '2026-11-24',
      pending: [{ id: 'buf_10', logical_date: '2026-11-23', source_type: 'extracted', target: 'note', content: 'Remember release freeze' }],
    })
    const { preStepListener } = startTeam(t, { services: { dshMemory: mem.service } })
    const ctrlMiddleware = preStepListener()

    // Simulates dsh-memory's post-next() delta/briefing pre-step middleware.
    const dshMemoryMiddleware = async (_payload, next) => {
      const decision = await next()
      if (!mem.isDelivered()) {
        mem.service.markBriefingDelivered({ date: '2026-11-24' })
        return {
          ...decision,
          messages: [{ role: 'user', source: { kind: 'dsh-memory/delta' }, content: [{ type: 'text', text: 'duplicate memory briefing' }] }, ...decision.messages],
        }
      }
      return decision
    }

    const stack = ctrlFirst ? [ctrlMiddleware, dshMemoryMiddleware] : [dshMemoryMiddleware, ctrlMiddleware]

    // Bare handoff turn must NOT trigger briefing or mark delivered.
    const handoffMsg = { role: 'user', source: { kind: 'bot', handoff: true }, content: [{ type: 'text', text: '[Handoff]' }] }
    const handoffDecision = await ctrlMiddleware({ agent: { id: 'm1' }, step: 1, messages: [handoffMsg] }, async () => ({ kind: 'enter', messages: [handoffMsg] }))
    assert.equal(handoffDecision.messages.length, 1)
    assert.equal(mem.markCalls.length, 0)

    // First real user message injects unified briefing once, before userMsg, and prevents dsh-memory duplicate.
    const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '早安，今天有什么安排？' }] }
    const firstDecision = await runPipeline(stack, { agent: { id: 'm1' }, step: 1, messages: [userMsg] }, () => ({ kind: 'enter', messages: [userMsg] }))
    assert.equal(firstDecision.messages.length, 2, `ctrlFirst=${ctrlFirst}`)
    assert.equal(firstDecision.messages[0].source?.kind, 'dsh-ctrl/briefing')
    assert.equal(firstDecision.messages[1], userMsg)
    assert.equal(mem.markCalls.length, 1)

    // Second turn on the same logical day injects nothing.
    const userMsg2 = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续干活' }] }
    const secondDecision = await runPipeline(stack, { agent: { id: 'm1' }, step: 1, messages: [userMsg2] }, () => ({ kind: 'enter', messages: [userMsg2] }))
    assert.deepEqual(secondDecision.messages, [userMsg2])
  }
})

test('pre-step works without dshMemory for waiting tickets and stays quiet when nothing needs attention', async (t) => {
  const quiet = startTeam(t)
  const quietUser = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
  const quietDecision = await quiet.preStepListener()({ agent: { id: 'm1' }, step: 1, messages: [quietUser] }, async () => ({ kind: 'enter', messages: [quietUser] }))
  assert.deepEqual(quietDecision.messages, [quietUser])

  const withTicket = startTeam(t)
  await withTicket.run('ticket_create', { title: 'Approve Migration', goal: 'Run DB script', status: 'waiting_user' }, 'm1')
  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }
  const decision = await withTicket.preStepListener()({ agent: { id: 'm1' }, step: 1, messages: [userMsg] }, async () => ({ kind: 'enter', messages: [userMsg] }))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].source.kind, 'dsh-ctrl/briefing')
  assert.match(decision.messages[0].content[0].text, /Approve Migration/)
})

test('ctrl_briefing tool enforces permissions and delegates confirm/dismiss', async (t) => {
  const mem = createFakeMemory({
    date: '2026-11-24',
    pending: [{ id: 'buf_1', logical_date: '2026-11-23', source_type: 'explicit', target: 'profile', content: 'Fact' }],
  })
  const { run } = startTeam(t, { services: { dshMemory: mem.service } })

  // Ordinary and private Bots cannot invoke ctrl_briefing.
  assert.match(await run('ctrl_briefing', { action: 'get' }, 'b2'), /Only a non-private Main Bot/)
  assert.match(await run('ctrl_briefing', { action: 'get' }, 'p1'), /Only a non-private Main Bot/)

  const got = await run('ctrl_briefing', { action: 'get' }, 'm1')
  assert.match(got, /buf_1/)

  const confirmed = await run('ctrl_briefing', {
    action: 'confirm',
    approve_ids: ['buf_1'],
    reject_ids: ['buf_2'],
    settle_now: true,
    reason: 'morning review',
  }, 'm1')
  assert.match(confirmed, /1 approved, 1 rejected; settled approved entries immediately/)
  assert.equal(mem.confirmCalls.length, 1)
  assert.deepEqual(mem.confirmCalls[0].approveIds, ['buf_1'])
  assert.deepEqual(mem.confirmCalls[0].rejectIds, ['buf_2'])
  assert.equal(mem.confirmCalls[0].settleNow, true)
  assert.equal(mem.isDelivered(), true)

  const dismissed = await run('ctrl_briefing', { action: 'dismiss', date: '2026-11-24' }, 'm1')
  assert.match(dismissed, /Dismissed unified briefing for 2026-11-24/)
})

test('same-day ctrl_briefing filters auto ticket-milestone notes while preserving regular notes', async (t) => {
  const mem = createFakeMemory({
    date: '2026-11-25',
    pending: [
      {
        id: 'buf_auto',
        logical_date: '2026-11-25',
        source_type: 'extracted',
        target: 'note',
        producer: 'dsh-ctrl/ticket-milestone',
        content: '[Ticket tkt-1111 完成] Build API：Done.',
      },
      {
        id: 'buf_user',
        logical_date: '2026-11-25',
        source_type: 'extracted',
        target: 'note',
        producer: 'dsh-memory/extract',
        content: 'Remember to renew cert tomorrow',
      },
    ],
  })
  const { rt, run } = startTeam(t, { services: { dshMemory: mem.service } })
  const briefing = rt.ctrlBriefing.getUnifiedBriefing({ botId: 'm1', date: '2026-11-25' })
  assert.equal(briefing.memory.buffer.pending.length, 1)
  assert.equal(briefing.memory.buffer.pending[0].id, 'buf_user')
  assert.equal(briefing.memory.buffer.totalPending, 1)

  const toolText = await run('ctrl_briefing', { action: 'get', date: '2026-11-25' }, 'm1')
  assert.doesNotMatch(toolText, /buf_auto/)
  assert.match(toolText, /buf_user/)

  // When only auto milestone notes exist and no yesterday highlights/tickets exist, hasContent is false.
  const autoOnly = createFakeMemory({
    date: '2026-11-25',
    pending: [
      {
        id: 'buf_only_auto',
        logical_date: '2026-11-25',
        source_type: 'extracted',
        target: 'note',
        producer: 'dsh-ctrl/ticket-milestone',
        content: '[Ticket tkt-2222 完成] Sync：Done.',
      },
    ],
  })
  const quiet = startTeam(t, { services: { dshMemory: autoOnly.service } })
  const quietBriefing = quiet.rt.ctrlBriefing.getUnifiedBriefing({ botId: 'm1', date: '2026-11-25' })
  assert.equal(quietBriefing.hasContent, false)
})

test('prompt.js guides memory_search primary usage when external memory is active and preserves builtin read_own_chat otherwise', (t) => {
  const builtin = startTeam(t, { memory: true })
  const builtinPrompt = builtin.ctx.sections.get('bot-identity').text({ agent: { id: 'm1' } })
  assert.match(builtinPrompt, /call read_own_chat with words to look for/)
  assert.doesNotMatch(builtinPrompt, /call memory_search/)

  const mem = createFakeMemory({ date: '2026-11-25' })
  const withExternal = startTeam(t, { services: { dshMemory: mem.service }, memory: true })
  const externalPrompt = withExternal.ctx.sections.get('bot-identity').text({ agent: { id: 'm1' } })
  assert.match(externalPrompt, /call memory_search \(with 2–3 short core keywords\) and memory_read_context first/)
  assert.match(externalPrompt, /Use read_own_chat only to inspect an earlier part's "\[Handoff · part N\]" note/)

  const disabledBuiltin = startTeam(t, { memory: false })
  const disabledPrompt = disabledBuiltin.ctx.sections.get('bot-identity').text({ agent: { id: 'm1' } })
  assert.match(disabledPrompt, /call memory_search/)
})

test('ctrl_briefing defaults settle_now to true, shows honest diffDays & rolloverAlerts, delegates commitments, and masks memory_briefing on Chief only', async (t) => {
  const mem = createFakeMemory({
    date: '2026-12-10',
    diffDays: 3,
    pending: [{ id: 'buf_9', logical_date: '2026-12-07', source_type: 'correction', target: 'profile', content: 'Prefer immediate commit' }],
    highlights: { hasContent: true, decisions: ['Ship resilience fix'], lessons: [], openQuestions: [], happened: [] },
    rolloverAlerts: [{ logicalDate: '2026-12-09', status: 'failed', errorKind: 'recoverable', error: 'ACCOUNT_SIGN_IN_REQUIRED' }],
  })

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-briefing-c39-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const restrictedBySession = new Map()
  const ctx = fakeContext({ services: { dshMemory: mem.service } })
  ctx.tools.schemas = () => [{ name: 'memory_briefing' }, { name: 'memory_buffer_manage' }]

  const makeAgent = (id) => {
    const denied = []
    restrictedBySession.set(id, denied)
    return {
      id,
      session: { id },
      ctx: {
        tools: {
          register: () => () => {},
          restrict: ({ deny }) => {
            denied.push(...deny)
            return () => {}
          },
        },
        effect: () => {},
        on: () => () => {},
      },
    }
  }

  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const chiefAgent = makeAgent('m1')
  const privateAgent = makeAgent('p1')
  await ctx.emitAsync('agent/created', { agent: chiefAgent })
  await ctx.emitAsync('agent/created', { agent: privateAgent })

  // Chief masks duplicate memory_briefing while keeping memory_buffer_manage; private bot does not mask memory_briefing
  assert.deepEqual(restrictedBySession.get('m1'), ['memory_briefing'])
  assert.deepEqual(restrictedBySession.get('p1'), [])

  const ctrlBriefing = rt.teamTools.find(item => item.name === 'ctrl_briefing')
  const briefingText = await ctrlBriefing.execute({ action: 'get', date: '2026-12-10' }, { agent: chiefAgent })
  assert.match(briefingText, /最近日报亮点（2026-11-23 · 3 天前）/)
  assert.match(briefingText, /待补跑 \/ 异常日结提醒/)
  assert.match(briefingText, /2026-12-09/)

  // Default settle_now omits flag -> true
  const defaultConfirm = await ctrlBriefing.execute({ action: 'confirm', approve_ids: ['buf_9'] }, { agent: chiefAgent })
  assert.match(defaultConfirm, /settled approved entries immediately/)
  assert.equal(mem.confirmCalls.at(-1).settleNow, true)

  // Explicit settle_now: false preserves defer opt-out
  await ctrlBriefing.execute({ action: 'confirm', approve_ids: ['buf_9'], settle_now: false }, { agent: chiefAgent })
  assert.equal(mem.confirmCalls.at(-1).settleNow, false)

  // Commitment radar actions pass through ctrl_briefing
  const added = await ctrlBriefing.execute({ action: 'add_commitment', commitment_summary: '补齐 P0 回归测试', due_date: '2026-12-12' }, { agent: chiefAgent })
  assert.match(added, /Added commitment cmt_1/)
  const listed = await ctrlBriefing.execute({ action: 'commitments' }, { agent: chiefAgent })
  assert.match(listed, /cmt_1/)
  const closed = await ctrlBriefing.execute({ action: 'close_commitment', commitment_ids: ['cmt_1'] }, { agent: chiefAgent })
  assert.match(closed, /Updated 1 commitment\(s\) to "done"/)
})

test('zero-ticket morning briefing delivery and confirm preserve lazy tickets.sqlite invariant (I2)', async (t) => {
  const mem = createFakeMemory({
    date: '2026-12-11',
    pending: [{ id: 'buf_lazy', logical_date: '2026-12-10', source_type: 'explicit', target: 'profile', content: 'Keep lazy store' }],
  })
  const { home, run, rt, preStepListener } = startTeam(t, { services: { dshMemory: mem.service } })

  const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '早上好' }] }
  const decision = await preStepListener()({ agent: { id: 'm1' }, step: 1, messages: [userMsg] }, async () => ({ kind: 'enter', messages: [userMsg] }))
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].source.kind, 'dsh-ctrl/briefing')
  assert.equal(rt.hasTicketStore(), false)
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)

  await run('ctrl_briefing', { action: 'confirm', approve_ids: ['buf_lazy'] }, 'm1')
  await run('ctrl_briefing', { action: 'dismiss', date: '2026-12-11' }, 'm1')
  assert.equal(rt.hasTicketStore(), false)
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
  assert.equal(mem.isDelivered(), true)
})
