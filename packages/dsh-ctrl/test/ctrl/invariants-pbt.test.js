import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { formatSkillMarkdown, parseSkillMarkdown, USER_RANK } from '../../src/host/ctrl/skills.js'
import {
  ASSIGNMENT_STATUSES,
  createTicketStore,
  DEFAULT_EFFECT_LEASE_MS,
  TERMINAL_TICKET_STATUSES,
} from '../../src/host/ctrl/tickets.js'
import { fakeContext } from '../fake-ctx.js'

const BASE_SEED = Number.parseInt(process.env.PBT_SEED ?? '20261211', 10) || 20261211

function makePrng(seed) {
  let s = seed >>> 0
  const next = () => {
    s = (s + 0x6D2B79F5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min, max) => Math.floor(next() * (max - min + 1)) + min
  const pick = arr => arr[int(0, arr.length - 1)]
  const bool = (p = 0.5) => next() < p
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const token = (len = 8) => Array.from({ length: len }, () => chars[int(0, chars.length - 1)]).join('')
  return { next, int, pick, bool, token }
}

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

test('PBT 1: Ticket/Assignment/Effect/Usage state machine preserves monotonic revisions, terminal immutability, and lease expiration convergence (#27/#29/I5)', (t) => {
  for (let trial = 0; trial < 20; trial += 1) {
    const seed = BASE_SEED + trial * 19
    const rng = makePrng(seed)
    const dir = mkdtempSync(join(tmpdir(), `ctrl-pbt-sm-${seed}-`))
    const store = createTicketStore(join(dir, 'tickets.sqlite'))
    t.after(() => {
      try { store.close() } catch {}
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })

    let now = 1_700_000_000_000
    const created = store.create({
      title: `Ticket ${rng.token(5)}`,
      goal: `Verify state machine invariants ${rng.token(8)}`,
      ownerBotId: 'm1',
      createdByBotId: 'm1',
    })
    let lastRevision = created.revision
    const knownKeys = new Set()

    for (let step = 0; step < 25; step += 1) {
      now += rng.int(100, 120_000)
      const ticket = store.get(created.id)
      const action = rng.pick(['update', 'dispatch', 'dup_dispatch', 'usage', 'claim', 'stall_lease', 'complete_or_fail'])

      if (TERMINAL_TICKET_STATUSES.has(ticket.status)) {
        assert.throws(() => store.update(ticket.id, { nextStep: 'after-terminal' }), /cannot be modified/)
        assert.throws(() => store.createAssignment({ ticketId: ticket.id, now }), /Cannot create assignment/)
        continue
      }

      if (action === 'update') {
        const nextStatus = rng.pick(['open', 'in_progress', 'waiting_user', 'blocked', 'review'])
        const updated = store.update(ticket.id, { status: nextStatus, nextStep: `step-${step}` })
        assert.equal(updated.revision, lastRevision + 1, `seed=${seed}: revision must strictly increment`)
        assert.throws(
          () => store.update(ticket.id, { nextStep: 'stale' }, { expectedRevision: lastRevision }),
          /Revision conflict/,
        )
        lastRevision = updated.revision
      } else if (action === 'dispatch' || action === 'dup_dispatch') {
        const key = action === 'dup_dispatch' && knownKeys.size > 0
          ? [...knownKeys][0]
          : `key:${step}:${rng.token(4)}`
        const expectedDup = knownKeys.has(key)
        const res = store.dispatchWithEffect({
          ticketId: ticket.id,
          idempotencyKey: key,
          maxAttempts: rng.int(2, 4),
          now,
        })
        assert.equal(res.deduplicated, expectedDup, `seed=${seed}: idempotencyKey mismatch for ${key}`)
        knownKeys.add(key)
      } else if (action === 'usage') {
        const activeAsg = store.listAssignments({ ticketId: ticket.id, activeOnly: true, limit: 1 })[0]
        if (activeAsg) {
          const prevTokens = activeAsg.tokenUsage
          const prevSteps = activeAsg.stepCount
          const nextTokens = prevTokens + rng.int(0, 500)
          const nextSteps = prevSteps + rng.int(0, 2)
          const updated = store.updateAssignmentUsage(activeAsg.id, {
            stepCount: nextSteps,
            tokenUsage: nextTokens,
            now,
          })
          assert.ok(updated.tokenUsage >= prevTokens)
          assert.ok(updated.stepCount >= prevSteps)
          assert.ok(ASSIGNMENT_STATUSES.includes(updated.status))
        }
      } else if (action === 'claim') {
        const due = store.claimDueEffects({ now, limit: 5, kinds: ['dispatch_assignment'] })
        for (const eff of due) {
          assert.equal(eff.status, 'running')
          assert.ok(eff.attempts < eff.maxAttempts)
        }
      } else if (action === 'stall_lease') {
        const running = store.listEffects({ status: 'running', ticketId: ticket.id })
        if (running.length > 0) {
          now += DEFAULT_EFFECT_LEASE_MS + 1000
          const reclaimed = store.claimDueEffects({ now, limit: 5, kinds: ['dispatch_assignment'] })
          // Any non-exhausted running effect whose lease elapsed becomes pending & immediately claimable
          for (const item of running) {
            const after = store.getEffect(item.id)
            assert.equal(after.attempts, item.attempts + 1)
            if (after.attempts >= after.maxAttempts) {
              assert.equal(after.status, 'dead')
            } else {
              assert.ok(reclaimed.some(r => r.id === item.id) || after.status === 'pending' || after.status === 'running')
            }
          }
        }
      } else if (action === 'complete_or_fail') {
        const running = store.listEffects({ status: 'running', ticketId: ticket.id })
        for (const eff of running) {
          if (rng.bool(0.5)) {
            const done = store.completeEffect(eff.id, { now })
            assert.equal(done.status, 'done')
          } else {
            const failed = store.failEffect(eff.id, 'transient boom', { now, baseDelayMs: 500 })
            assert.ok(failed.status === 'pending' || failed.status === 'dead')
          }
        }
      }
    }

    // Converge all active effects to terminal states via bounded pump steps
    for (let tick = 0; tick < 20; tick += 1) {
      now += DEFAULT_EFFECT_LEASE_MS + 120_000
      const claimed = store.claimDueEffects({ now, limit: 20, kinds: ['dispatch_assignment'] })
      if (claimed.length === 0) break
      for (const eff of claimed) {
        store.completeEffect(eff.id, { now })
      }
    }
    const leftovers = store.listEffects({ ticketId: created.id }).filter(e => e.status === 'pending' || e.status === 'running')
    assert.equal(leftovers.length, 0, `seed=${seed}: non-terminal effects remained: ${JSON.stringify(leftovers)}`)

    // Move ticket to done and verify terminal lock
    const finalTicket = store.update(created.id, { status: 'done' })
    assert.equal(finalTicket.status, 'done')
    assert.throws(() => store.update(created.id, { status: 'open' }), /cannot be modified/)
  }
})

test('PBT 2: TicketStore.updateMeta preserves all concurrent writes and double-resolve never duplicates tickets (I4)', async (t) => {
  const rng = makePrng(BASE_SEED + 73)
  const home = mkdtempSync(join(tmpdir(), 'ctrl-pbt-meta-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  let deliverCount = 0
  const rt = createRuntime(ctx, { home, memory: false })
  rt.deliver = async () => { deliverCount += 1; return `ex-${deliverCount}` }
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const store = rt.openTicketStore()
  // 50 interleaved updateMeta counter & array updates must lose zero increments
  const workers = Array.from({ length: 50 }, (_, idx) => Promise.resolve().then(() => {
    store.updateMeta('pbt:counter', (prev) => {
      const state = prev && typeof prev === 'object' ? prev : { count: 0, ids: [] }
      return { count: state.count + 1, ids: [...state.ids, `w-${idx}`] }
    })
  }))
  await Promise.all(workers)
  const meta = store.getMeta('pbt:counter')
  assert.equal(meta.count, 50)
  assert.equal(meta.ids.length, 50)

  // Concurrent/sequential double-resolve across randomized option kinds creates at most 1 Ticket
  for (let i = 0; i < 15; i += 1) {
    const tkt = store.create({
      title: `Research ${i}`,
      goal: `Analyze topic ${rng.token(6)}`,
      ownerBotId: 'm1',
      createdByBotId: 'm1',
      status: 'review',
    })
    const card = rt.decisionCards.createCard({
      ticketId: tkt.id,
      ownerBotId: 'm1',
      title: `Card ${i}`,
      summary: `Summary ${rng.token(8)}`,
    })
    const countBefore = store.list({ limit: 200 }).length
    const r1 = rt.decisionCards.resolve({ id: card.id, optionId: 'create_ticket' })
    const r2 = rt.decisionCards.resolve({ id: card.id, optionId: 'create_ticket' })
    const [res1, res2] = await Promise.all([r1, r2])
    const countAfter = store.list({ limit: 200 }).length
    assert.equal(countAfter - countBefore, 1, `trial=${i}: double resolve created extra ticket`)
    assert.equal([res1.alreadyResolved === true, res2.alreadyResolved === true].filter(Boolean).length, 1)
  }
})

test('PBT 3: zero-ticket read paths, briefings, and scheduled workflow pre-step keep tickets.sqlite uncreated (I2)', async (t) => {
  const rng = makePrng(BASE_SEED + 149)
  const home = mkdtempSync(join(tmpdir(), 'ctrl-pbt-lazy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  let route
  const ctx = fakeContext({
    services: {
      sessionController: { resolveAgent: async () => undefined },
      dshMemory: {
        contractVersion: 1,
        home,
        getCurrentLogicalDate: () => '2026-12-11',
        getMorningBriefing: () => ({
          date: '2026-12-11',
          scope: 'default',
          hasContent: true,
          alreadyDelivered: false,
          yesterday: { date: '2026-12-10', diffDays: 1, highlights: { hasContent: true, decisions: ['Keep lazy'], lessons: [], openQuestions: [], happened: [] } },
          buffer: { pending: [], approved: [], totalPending: 0, totalApproved: 0 },
          sectionsMarkdown: '### 昨日日报亮点（2026-12-10）\n- Keep lazy',
          markdown: '# 2026-12-11 每日记忆晨报\n\n### 昨日日报亮点（2026-12-10）\n- Keep lazy',
        }),
        getMemoryOverview: () => ({
          available: true,
          logicalDate: '2026-12-11',
          home,
          profile: { exists: false, content: '', chars: 0 },
          entities: [],
          lessons: [],
          journals: { dates: [], latestDate: null, latestContent: '' },
          buffer: { pending: [], approved: [], totalPending: 0, totalApproved: 0 },
        }),
        markBriefingDelivered: () => ({ ok: true, date: '2026-12-11' }),
        confirmBufferItems: async () => ({ ok: true, approved: [], rejected: [] }),
        listEntities: () => [],
        listLessons: () => [],
      },
    },
  })
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home, memory: false })
  rt.eventsBackwards = async function * () {}
  t.after(async () => {
    await rt.ticketQueue?.drain?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const callEndpoint = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const runTool = (name, args, botId = 'm1') => rt.teamTools.find(item => item.name === name).execute(args, { agent: { id: botId } })
  const runPreStep = (msg) => ctx.listeners.get('agent/pre-step').reduceRight(
    (next, fn) => () => fn({
      agent: { id: 'm1', session: { id: 'm1', surface: {}, header: {} } },
      step: 1,
      signal: new AbortController().signal,
      messages: [msg],
    }, next),
    async () => ({ kind: 'enter', messages: [msg] }),
  )()

  const actions = [
    () => callEndpoint('state'),
    () => callEndpoint('ctrl-inbox'),
    () => callEndpoint('ctrl-workflows'),
    () => callEndpoint('ctrl-ticket-usage'),
    () => callEndpoint('ctrl-memory-overview'),
    () => runTool('ctrl_briefing', { action: 'get' }),
    () => runTool('ctrl_briefing', { action: 'confirm', approve_ids: [] }),
    () => runTool('ctrl_briefing', { action: 'dismiss', date: '2026-12-11' }),
    () => runTool('ctrl_workflow_schedule', { action: 'list' }),
    () => Promise.resolve(rt.decisionCards.list()),
    () => runPreStep({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }),
    () => runPreStep({ role: 'user', source: { kind: 'schedule' }, content: [{ type: 'text', text: '[CTRL_WORKFLOW:swf-12345678] test' }] }),
  ]

  for (let step = 0; step < 30; step += 1) {
    await rng.pick(actions)()
    assert.equal(rt.hasTicketStore(), false, `step=${step}: read/briefing path eagerly opened ticket store`)
    assert.equal(existsSync(join(home, 'tickets.sqlite')), false, `step=${step}: tickets.sqlite materialized on zero-ticket system`)
  }
})

test('PBT 4: SKILL.md format/parse round-trip holds and adversarial slugs are rejected 100% (#24/#34)', (t) => {
  const rng = makePrng(BASE_SEED + 211)
  const home = mkdtempSync(join(tmpdir(), 'ctrl-pbt-skills-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  rt.eventsBackwards = async function * () {}
  t.after(async () => {
    await rt.ticketQueue?.drain?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  for (let i = 0; i < 60; i += 1) {
    const draft = {
      name: `skill-${i}-${rng.token(5)}`,
      description: `Reusable procedure ${rng.token(10)}`.slice(0, 120),
      triggers: Array.from({ length: rng.int(1, 3) }, () => `trig-${rng.token(4)}`),
      directions: [rng.pick(['coding', 'research', 'writing'])],
      tags: ['distilled', `t-${rng.token(3)}`],
      content: `# Title ${i}\n\n- Step ${rng.token(12)}\n- Verify checks`,
    }
    const formatted = formatSkillMarkdown(draft)
    const parsed = parseSkillMarkdown(formatted)
    assert.equal(parsed.name, draft.name)
    assert.equal(parsed.description, draft.description)
    assert.deepEqual(parsed.triggers, draft.triggers)
    assert.deepEqual(parsed.directions, draft.directions)
    assert.deepEqual(parsed.tags, draft.tags)
    assert.equal(parsed.content, draft.content)
    assert.equal(formatSkillMarkdown(parsed), formatted)

    if (i < 10) {
      const saved = rt.ctrlSkills.saveUserSkill(draft)
      assert.equal(saved.ok, true)
      assert.equal(rt.ctrlSkills.listSkills().find(s => s.name === draft.name)?.rank, USER_RANK)
    }
  }

  const badSlugs = [
    '',
    '../escape',
    '..\\escape',
    'UpperCase',
    'has space',
    'a/b',
    'a\\b',
    '.hidden',
    'bad\0slug',
    '-leading-dash',
    'x'.repeat(70),
  ]
  for (let i = 0; i < 50; i += 1) {
    const bad = i < badSlugs.length ? badSlugs[i] : `${rng.pick(['../', 'A', 'a/', '.'])}${rng.token(6)}`
    assert.throws(() => formatSkillMarkdown({ name: bad, description: 'desc', content: 'body' }))
    assert.throws(() => rt.ctrlSkills.saveUserSkill({ name: bad, description: 'desc', content: 'body' }))
  }
})

test('PBT 5: scheduled workflows track Part moves without stale sessionId and suppress duplicate Chief creation (I6)', async (t) => {
  const rng = makePrng(BASE_SEED + 313)
  const home = mkdtempSync(join(tmpdir(), 'ctrl-pbt-swf-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const deletedSchedules = []
  const createdSchedules = []
  let activeChiefSession = 'm1'
  const ctx = fakeContext({
    services: {
      sessionController: { resolveAgent: async () => undefined },
      schedule: {
        async create(sessionId, opts) {
          const item = { id: `sch-${createdSchedules.length + 1}`, sessionId, ...opts }
          createdSchedules.push(item)
          return item
        },
        async delete({ sessionId, id }) {
          if (sessionId !== activeChiefSession) {
            throw new Error(`Schedule ${id} is not in session ${sessionId} (live=${activeChiefSession})`)
          }
          deletedSchedules.push({ sessionId, id })
        },
      },
    },
  })

  const rt = createRuntime(ctx, { home, memory: false })
  await rt.load()
  // Simulate DSH Part handoff updating Chief's active session while preserving chatOwners mapping
  rt.chatOf = botId => (botId === 'm1' ? activeChiefSession : botId)
  rt.eventsBackwards = async function * () {}
  t.after(async () => {
    await rt.ticketQueue?.drain?.()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const wfTool = rt.teamTools.find(item => item.name === 'ctrl_workflow_schedule')
  const preStepStack = ctx.listeners.get('agent/pre-step')

  for (let trial = 0; trial < 12; trial += 1) {
    const part1 = `m1-part-${trial}-a`
    const part2 = `m1-part-${trial}-b`
    activeChiefSession = part1
    rt.chatOwners.set(part1, 'm1')
    rt.chatOwners.set(part2, 'm1')

    const createdOut = await wfTool.execute({
      action: 'create',
      name: `Routine ${trial} ${rng.token(4)}`,
      timing_kind: 'daily',
      time: '09:00',
      goal: `Execute isolated verification task ${trial}`,
    }, { agent: { id: part1 } })
    const wfId = /(swf-[a-f0-9]+)/.exec(createdOut)[1]

    // Switch Part (mirrors parts.js moving schedules from part1 -> part2)
    activeChiefSession = part2

    // Simulated schedule fire in Part 2 triggers session/event + Chief agent/pre-step
    const scheduleEvent = {
      id: `evt-${trial}`,
      type: 'user/message',
      data: {
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: `[CTRL_WORKFLOW:${wfId}] Routine ${trial}` }],
      },
    }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      listener({ id: part2 }, scheduleEvent)
    }

    const schedMsg = {
      role: 'user',
      source: { kind: 'schedule' },
      content: [{ type: 'text', text: `[CTRL_WORKFLOW:${wfId}] Routine ${trial}` }],
    }
    const agent = { id: part2, session: { id: part2, surface: {}, header: {} } }
    const signal = new AbortController().signal
    const decision = await preStepStack.reduceRight(
      (next, fn) => () => fn({ agent, step: 1, signal, messages: [schedMsg] }, next),
      async () => ({ kind: 'enter', messages: [schedMsg] }),
    )()

    assert.equal(decision.messages[0].source?.kind, 'dsh-ctrl/scheduled-workflow-notice')
    assert.match(decision.messages[0].content[0].text, /严禁重复调用 `ticket_create`/)
    assert.match(decision.messages[0].content[0].text, new RegExp(wfId))

    // Normal user prompt must NOT inject workflow suppression notice
    const normalMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check status' }] }
    const normalDecision = await preStepStack.reduceRight(
      (next, fn) => () => fn({ agent, step: 1, signal, messages: [normalMsg] }, next),
      async () => ({ kind: 'enter', messages: [normalMsg] }),
    )()
    assert.equal(normalDecision.messages.some(m => m.source?.kind === 'dsh-ctrl/scheduled-workflow-notice'), false)

    // Delete in Part 2 MUST target activeChiefSession (part2) and succeed without stale Part-1 sessionId error
    const delOut = await wfTool.execute({ action: 'delete', id: wfId }, { agent: { id: part2 } })
    assert.match(delOut, /Deleted scheduled workflow/)
    assert.equal(deletedSchedules.at(-1).sessionId, part2)
  }
})
