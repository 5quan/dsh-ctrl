import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { TICKET_MILESTONE_PRODUCER } from '../../src/host/ctrl/memory-bridge.js'
import { createTicketStore } from '../../src/host/ctrl/tickets.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Dev', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function createHarness(t, { withMemory = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-panel-api-'))
  const memHome = mkdtempSync(join(tmpdir(), 'ds-bot-panel-mem-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  if (withMemory) {
    mkdirSync(join(memHome, 'entities'), { recursive: true })
    mkdirSync(join(memHome, 'lessons'), { recursive: true })
    mkdirSync(join(memHome, 'journals'), { recursive: true })
    writeFileSync(join(memHome, 'PROFILE.md'), '# Core Profile\n- User prefers TypeScript\n', 'utf8')
    writeFileSync(join(memHome, 'entities', 'alice.md'), '# Alice\n\n- type: person\n- status: active\n- aliases: Ali\n\n## 事实记录\n- Works on backend\n', 'utf8')
    writeFileSync(join(memHome, 'lessons', 'win-ps.md'), '# Windows PowerShell\n\n- status: active\n- tags: windows, ps\n- triggers: powershell\n\n## 避坑条目\n- Do not chain commands with && in PS 5.1\n', 'utf8')
    writeFileSync(join(memHome, 'journals', '2026-11-25.md'), '# 2026-11-25\n- Earlier log\n', 'utf8')
    writeFileSync(join(memHome, 'journals', '2026-11-26.md'), '# 2026-11-26\n- Latest log\n', 'utf8')
  }

  const confirmCalls = []
  const pendingItems = [
    { id: 'buf-1', logical_date: '2026-11-26', source_type: 'extracted', target: 'profile', content: 'Remember this preference' },
    { id: 'buf-auto', logical_date: '2026-11-26', source_type: 'extracted', target: 'note', producer: TICKET_MILESTONE_PRODUCER, content: '[Ticket done] auto note' },
  ]
  const docPathFor = (kind, key) => {
    const k = String(key ?? '').trim()
    if (kind === 'profile') return join(memHome, 'PROFILE.md')
    if (kind === 'journal') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) throw new Error('Journal key must be YYYY-MM-DD.')
      return join(memHome, 'journals', `${k}.md`)
    }
    if ((kind === 'entity' || kind === 'lesson') && /^[a-zA-Z0-9._-]+$/.test(k) && !k.includes('..')) {
      return join(memHome, kind === 'entity' ? 'entities' : 'lessons', `${k}.md`)
    }
    throw new Error(`Invalid ${kind} key.`)
  }
  const dshMemory = {
    contractVersion: 1,
    home: memHome,
    getCurrentLogicalDate: () => '2026-11-26',
    getMorningBriefing: (opts = {}) => {
      const excluded = new Set(Array.isArray(opts?.excludeProducers) ? opts.excludeProducers : [])
      const pending = pendingItems.filter(item => !(item.target === 'note' && excluded.has(item.producer)))
      return {
        date: '2026-11-26',
        scope: 'default',
        hasContent: true,
        alreadyDelivered: false,
        yesterday: null,
        buffer: {
          pending,
          approved: [{ id: 'buf-app', logical_date: '2026-11-26', source_type: 'explicit', target: 'entity:alice', content: 'Approved item' }],
          totalPending: pending.length,
          totalApproved: 1,
        },
        sectionsMarkdown: '',
        markdown: '',
      }
    },
    getMemoryOverview: () => ({
      available: true,
      logicalDate: '2026-11-26',
      home: memHome,
      profile: {
        exists: existsSync(join(memHome, 'PROFILE.md')),
        content: existsSync(join(memHome, 'PROFILE.md')) ? readFileSync(join(memHome, 'PROFILE.md'), 'utf8') : '',
        chars: existsSync(join(memHome, 'PROFILE.md')) ? readFileSync(join(memHome, 'PROFILE.md'), 'utf8').length : 0,
      },
      entities: [{ slug: 'alice', name: 'Alice', type: 'person', status: 'active', aliases: ['Ali'], factCount: 1 }],
      lessons: [{ slug: 'win-ps', name: 'Windows PowerShell', status: 'active', tags: ['windows', 'ps'], triggers: ['powershell'], entryCount: 1 }],
      journals: {
        dates: ['2026-11-26', '2026-11-25'],
        latestDate: '2026-11-26',
        latestContent: existsSync(join(memHome, 'journals', '2026-11-26.md')) ? readFileSync(join(memHome, 'journals', '2026-11-26.md'), 'utf8') : '',
      },
      buffer: {
        pending: pendingItems.filter(item => item.producer !== TICKET_MILESTONE_PRODUCER),
        approved: [{ id: 'buf-app', logical_date: '2026-11-26', source_type: 'explicit', target: 'entity:alice', content: 'Approved item' }],
        totalPending: 1,
        totalApproved: 1,
      },
    }),
    readMemoryDoc: ({ kind, key } = {}) => {
      const target = docPathFor(kind, key)
      const exists = existsSync(target)
      return {
        kind,
        key: String(key ?? '').trim(),
        exists,
        content: exists ? readFileSync(target, 'utf8') : '',
        editable: kind !== 'journal',
      }
    },
    saveMemoryDoc: ({ kind, key, content } = {}) => {
      if (kind === 'journal') throw new Error('Daily journals are immutable and cannot be edited directly.')
      const target = docPathFor(kind, key)
      writeFileSync(target, String(content ?? ''), 'utf8')
      return { ok: true, kind, key: String(key ?? '').trim(), chars: String(content ?? '').length, snapshotsInvalidated: true }
    },
    listEntities: () => [{ slug: 'alice', name: 'Alice', type: 'person', status: 'active', aliases: ['Ali'], facts: [{ id: 'ent_01', content: 'Works on backend' }] }],
    listLessons: () => [{ slug: 'win-ps', name: 'Windows PowerShell', status: 'active', tags: ['windows', 'ps'], triggers: ['powershell'], entries: [{ id: 'les_01', content: 'Do not chain with &&' }] }],
    confirmBufferItems: async (opts) => {
      confirmCalls.push(opts)
      return { ok: true, approved: opts.approveIds ?? [], rejected: opts.rejectIds ?? [], settlement: opts.settleNow ? { profile: { committed: opts.approveIds ?? [] } } : null }
    },
  }

  const ctx = fakeContext()
  if (withMemory) ctx.get = name => (name === 'dshMemory' ? dshMemory : undefined)
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(memHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  return { home, memHome, rt, ctx, call, confirmCalls }
}

test('panel API degrades gracefully without dshMemory and preserves lazy tickets.sqlite invariant', async (t) => {
  const { home, call } = createHarness(t, { withMemory: false })

  const state = (await call('state')).value
  assert.equal(state.dshMemory, false)
  assert.equal(state.ctrlInbox.total, 0)
  assert.deepEqual(state.ctrlInbox.counts, { approvals: 0, tickets: 0, memory: 0, decisions: 0, notices: 0 })
  assert.equal(state.ctrlInbox.attention.quietNow, false)

  const overview = (await call('ctrl-memory-overview')).value
  assert.deepEqual(overview, { available: false })

  const inbox = (await call('ctrl-inbox')).value
  assert.equal(inbox.total, 0)
  assert.deepEqual(inbox.tickets, [])
  assert.deepEqual(inbox.approvals, [])
  assert.deepEqual(inbox.memoryPending, [])

  const usage = (await call('ctrl-ticket-usage')).value
  assert.deepEqual(usage.tickets, [])
  assert.equal(usage.totals.total, 0)

  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
})

test('ctrl-memory overview, read, save, confirm enforce validation and immutability', async (t) => {
  const { memHome, call, confirmCalls } = createHarness(t, { withMemory: true })

  const state = (await call('state')).value
  assert.equal(state.dshMemory, true)
  // Auto milestone note from TICKET_MILESTONE_PRODUCER is filtered out, leaving 1 pending item.
  assert.equal(state.ctrlInbox.total, 1)
  assert.deepEqual(state.ctrlInbox.counts, { approvals: 0, tickets: 0, memory: 1, decisions: 0, notices: 0 })

  const overview = (await call('ctrl-memory-overview')).value
  assert.equal(overview.available, true)
  assert.equal(overview.logicalDate, '2026-11-26')
  assert.match(overview.profile.content, /User prefers TypeScript/)
  assert.equal(overview.entities.length, 1)
  assert.equal(overview.entities[0].factCount, 1)
  assert.equal(overview.lessons.length, 1)
  assert.equal(overview.lessons[0].entryCount, 1)
  assert.deepEqual(overview.journals.dates, ['2026-11-26', '2026-11-25'])
  assert.match(overview.journals.latestContent, /Latest log/)
  assert.equal(overview.buffer.pending.length, 1)
  assert.equal(overview.buffer.pending[0].id, 'buf-1')

  // Read & save entity card atomically
  const readEnt = (await call('ctrl-memory-read', { kind: 'entity', key: 'alice' })).value
  assert.equal(readEnt.editable, true)
  assert.match(readEnt.content, /Works on backend/)

  const savedEnt = (await call('ctrl-memory-save', { kind: 'entity', key: 'alice', content: '# Alice\n\n## 事实记录\n- Updated role\n' })).value
  assert.equal(savedEnt.ok, true)
  assert.match(readFileSync(join(memHome, 'entities', 'alice.md'), 'utf8'), /Updated role/)

  // Read journal allowed; editing journal rejected
  const readJournal = (await call('ctrl-memory-read', { kind: 'journal', key: '2026-11-25' })).value
  assert.equal(readJournal.editable, false)
  assert.match(readJournal.content, /Earlier log/)

  const failJournalSave = await call('ctrl-memory-save', { kind: 'journal', key: '2026-11-25', content: 'hack' })
  assert.equal(failJournalSave.ok, false)
  assert.equal(failJournalSave.error.code, 'bot/invalid')

  // Reject path traversal
  const failTraversal = await call('ctrl-memory-read', { kind: 'entity', key: '../PROFILE' })
  assert.equal(failTraversal.ok, false)
  assert.equal(failTraversal.error.code, 'bot/invalid')

  // Confirm buffer items
  const confirmed = (await call('ctrl-memory-confirm', { approveIds: ['buf-1'], rejectIds: [], settleNow: true, reason: 'looks good' })).value
  assert.equal(confirmed.ok, true)
  assert.equal(confirmCalls.length, 1)
  assert.deepEqual(confirmCalls[0], { approveIds: ['buf-1'], rejectIds: [], settleNow: true, reason: 'looks good', scope: 'default' })
})

test('ctrl-inbox aggregates and prioritizes approvals, attention tickets, and pending memory', async (t) => {
  const { rt, ctx, call } = createHarness(t, { withMemory: true })
  await rt.load()
  const store = rt.openTicketStore()

  store.create({ id: 't-review', title: 'Pending Review', goal: 'Check', ownerBotId: 'b2', createdByBotId: 'm1', status: 'review' })
  store.create({ id: 't-due', title: 'Due Today', goal: 'Ship', ownerBotId: 'm1', createdByBotId: 'm1', status: 'in_progress', deadline: Date.now() - 60_000 })
  store.create({ id: 't-wait', title: 'Need Decision', goal: 'Pick one', ownerBotId: 'm1', createdByBotId: 'm1', status: 'waiting_user', waitingOn: 'user' })
  store.create({ id: 't-calm', title: 'Background Task', goal: 'Silent', ownerBotId: 'b2', createdByBotId: 'm1', status: 'in_progress', deadline: Date.now() + 7 * 86_400_000 })

  // Trigger a pending approval on Chief (hold DSH card open until host answers)
  const approvalPromise = ctx.listeners.get('approval/request').reduceRight(
    (next, fn) => () => fn({ agent: { id: 'm1' }, callId: 'call-1', toolName: 'bash', reason: 'Run deploy script' }, next),
    () => new Promise(() => {}),
  )()

  const inbox = (await call('ctrl-inbox')).value
  assert.equal(inbox.total, 5)
  assert.deepEqual(inbox.counts, { approvals: 1, tickets: 3, memory: 1, decisions: 0, notices: 0 })
  assert.equal(inbox.approvals[0].tool, 'bash')
  assert.deepEqual(inbox.tickets.map(item => item.title), ['Need Decision', 'Due Today', 'Pending Review'])
  assert.deepEqual(inbox.tickets[0].reasons, ['waiting_user'])
  assert.deepEqual(inbox.tickets[1].reasons, ['due'])

  // Read-only lock refuses writes but permits reads
  rt.readOnly = () => 'another host holds this team'
  const blockedWrite = await call('ctrl-memory-save', { kind: 'profile', content: 'x' })
  assert.equal(blockedWrite.ok, false)
  assert.equal(blockedWrite.error.code, 'bot/read-only')
  const okRead = await call('ctrl-inbox')
  assert.equal(okRead.ok, true)

  // Answer pending approval so open handle settles cleanly
  rt.readOnly = () => undefined
  await call('approval-answer', { id: inbox.approvals[0].id, choice: 'allow' })
  assert.equal(await approvalPromise, 'allowed-once')
})

test('ctrl-memory-read and ctrl-memory-save delegate to dshMemory.readMemoryDoc / saveMemoryDoc when provided (I1)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-panel-delegate-'))
  const memHome = mkdtempSync(join(tmpdir(), 'ds-bot-panel-mem-delegate-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const readCalls = []
  const saveCalls = []
  const dshMemory = {
    contractVersion: 1,
    home: memHome,
    getCurrentLogicalDate: () => '2026-12-11',
    readMemoryDoc: ({ kind, key }) => {
      readCalls.push({ kind, key })
      if (key === '../leak') throw Object.assign(new Error('Invalid entity key.'), { code: 'INVALID_ARGUMENT' })
      return { kind, key: key ?? '', exists: true, content: `# Mock ${kind}`, editable: kind !== 'journal' }
    },
    saveMemoryDoc: ({ kind, key, content }) => {
      saveCalls.push({ kind, key, content })
      if (content.includes('sk-secret-')) {
        throw Object.assign(new Error('Refused to store potential secret'), { code: 'SECRET_DETECTED' })
      }
      if (kind === 'journal') {
        throw Object.assign(new Error('Daily journals are immutable'), { code: 'IMMUTABLE_DOCUMENT' })
      }
      return { ok: true, kind, key: key ?? '', chars: content.length, snapshotsInvalidated: true }
    },
  }

  const ctx = fakeContext()
  ctx.get = name => (name === 'dshMemory' ? dshMemory : undefined)
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    rmSync(memHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const rd = (await call('ctrl-memory-read', { kind: 'entity', key: 'srv-a' })).value
  assert.equal(rd.content, '# Mock entity')
  assert.equal(readCalls.length, 1)

  const wr = (await call('ctrl-memory-save', { kind: 'entity', key: 'srv-a', content: '# Server A\n- safe' })).value
  assert.equal(wr.ok, true)
  assert.equal(wr.snapshotsInvalidated, true)
  assert.equal(saveCalls.length, 1)
  // Must NOT write directly to memHome when delegated to dshMemory.saveMemoryDoc
  assert.equal(existsSync(join(memHome, 'entities', 'srv-a.md')), false)

  const guardErr = await call('ctrl-memory-save', { kind: 'profile', content: 'key=sk-secret-1234567890' })
  assert.equal(guardErr.ok, false)
  assert.equal(guardErr.error.code, 'bot/invalid')
  assert.match(guardErr.error.message, /secret/)

  const immutErr = await call('ctrl-memory-save', { kind: 'journal', key: '2026-12-11', content: 'hack' })
  assert.equal(immutErr.ok, false)
  assert.equal(immutErr.error.code, 'bot/invalid')
  // panel-api must not fall back to direct disk access when dshMemory lacks getMemoryOverview
  const missingOverview = await call('ctrl-memory-overview')
  assert.equal(missingOverview.ok, false)
  assert.equal(missingOverview.error.code, 'bot/invalid')
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
})

test('channel state poll and ctrlLiveSummaries deduplicate getMorningBriefing/decisionCards/SQLite scans while keeping lazy tickets.sqlite (#44)', async (t) => {
  const { rt, call, home } = createHarness(t)
  let briefingCalls = 0
  const origGetMorning = rt.memoryBridge.getMorningBriefing
  rt.memoryBridge.getMorningBriefing = (opts) => {
    briefingCalls += 1
    return origGetMorning.call(rt.memoryBridge, opts)
  }
  const origListScheduled = rt.scheduledWorkflows.listWorkflows
  let scheduledCalls = 0
  rt.scheduledWorkflows.listWorkflows = () => {
    scheduledCalls += 1
    return origListScheduled()
  }

  // 1. State poll without tickets.sqlite: getMorningBriefing called once, scheduledWorkflows skipped, tickets.sqlite still absent
  const stateRes = await call('state', {})
  assert.equal(stateRes.ok, true)
  assert.equal(briefingCalls, 1)
  assert.equal(scheduledCalls, 0)
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)

  // 2. Compare ctrlLiveSummaries against ctrlInboxSummary + ctrlWorkflowsSummary
  briefingCalls = 0
  const fixedNow = Date.now() + 50
  const combined = rt.ctrlLiveSummaries({ now: fixedNow })
  assert.equal(briefingCalls, 1)
  assert.equal(scheduledCalls, 0)
  assert.deepEqual(combined.ctrlInbox, rt.ctrlInboxSummary())
  assert.deepEqual(combined.ctrlWorkflows, rt.ctrlWorkflowsSummary(fixedNow))

  // 3. Create an active waiting_user ticket + decision card, verify single SQLite store.list pass
  const store = rt.openTicketStore()
  store.create({
    title: 'Perf Check Ticket',
    goal: 'Verify single-pass summary',
    ownerBotId: 'm1',
    createdByBotId: 'm1',
    status: 'waiting_user',
    nextStep: 'Wait for user signoff',
  })
  rt.decisionCards.createCard({
    title: 'Approve Release',
    summary: 'Ready to cut build after benchmarks',
    ownerBotId: 'm1',
  })

  let listCalls = 0
  const origList = store.list
  store.list = (opts) => {
    listCalls += 1
    return origList(opts)
  }
  briefingCalls = 0
  const activeNow = Date.now() + 100
  const activeCombined = rt.ctrlLiveSummaries({ now: activeNow })
  assert.equal(briefingCalls, 1)
  assert.equal(listCalls, 1)
  assert.equal(scheduledCalls, 0)
  assert.equal(activeCombined.ctrlInbox.counts.tickets, 1)
  assert.equal(activeCombined.ctrlInbox.counts.decisions, 1)
  assert.equal(activeCombined.ctrlWorkflows.activeCount, 1)
  assert.deepEqual(activeCombined.ctrlInbox, rt.ctrlInboxSummary())
  assert.deepEqual(activeCombined.ctrlWorkflows, rt.ctrlWorkflowsSummary(activeNow))
})

test('TicketStore ctrl_meta cache is strongly consistent across multiple SQLite connections via PRAGMA data_version (#44)', (t) => {
  const { rt, home } = createHarness(t)
  const dbPath = join(home, 'tickets.sqlite')

  // Opening a card creates tickets.sqlite cleanly; second external connection modifies ctrl_meta directly
  const card = rt.decisionCards.createCard({
    title: 'Card V1',
    summary: 'Initial summary on conn 1',
    ownerBotId: 'm1',
  })
  assert.ok(card?.id)
  assert.equal(rt.decisionCards.list({ status: 'pending' }).length, 1)

  // Warm cache on connection 1 & verify caller mutation does not corrupt cached copy
  const store1 = rt.openTicketStore()
  store1.setMeta('sample:key', { nested: { count: 1 } }, 1000)
  const readA = store1.getMeta('sample:key')
  readA.nested.count = 999
  assert.equal(store1.getMeta('sample:key').nested.count, 1)

  // Mutate via external connection 2 -> PRAGMA data_version invalidates connection 1 cache immediately
  const store2 = createTicketStore(dbPath)
  try {
    store2.setMeta('sample:key', { nested: { count: 42 } }, 2000)
    const cards2 = store2.getMeta('decision-cards:list')
    cards2[0].title = 'Card V2 External'
    store2.setMeta('decision-cards:list', cards2, 2000)
  } finally {
    store2.close()
  }

  assert.equal(store1.getMeta('sample:key')?.nested?.count, 42)
  assert.equal(rt.decisionCards.list({ status: 'pending' })[0]?.title, 'Card V2 External')
})
