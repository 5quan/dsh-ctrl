import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import {
  IMMINENT_DEADLINE_MS,
  MAX_NORMAL_NOTICES,
  MAX_SILENT_ITEMS,
  classifyAttention,
  createAttentionManager,
  isQuietHours,
} from '../../src/host/ctrl/attention-manager.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Coder', role: 'Dev', instructions: '', createdAt: 2 },
    p1: { id: 'p1', sessionId: 'p1', name: 'PrivateBot', role: 'Private', instructions: '', private: true, createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function createFullHarness(t, { clockNow = () => Date.parse('2026-12-15T10:00:00+08:00') } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-attention-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const ctx = fakeContext()
  let nowValue = typeof clockNow === 'function' ? clockNow() : clockNow
  const clock = {
    now: () => nowValue,
    set: (next) => { nowValue = next },
    advance: (deltaMs) => { nowValue += deltaMs },
  }

  const deliveries = []
  let rt = null

  Object.assign(ctx, {
    sessions: { flush: async () => {} },
    agents: new Map([
      ['m1', { id: 'm1', status: 'idle', followup: () => {} }],
      ['b2', { id: 'b2', status: 'idle', followup: () => {} }],
      ['p1', { id: 'p1', status: 'idle', followup: () => {} }],
    ]),
  })

  rt = createRuntime(ctx, { home, memory: false, ctrl: { watchEnabled: false } })
  rt.phoneServe = () => {}
  // Re-attach phone handler on channel by reusing endpoint call style: invoke ctrlEndpoint after load
  rt.deliver = async (payload) => {
    deliveries.push(payload)
    return `ex-${deliveries.length}`
  }

  // Recreate attentionManager with test clock for deterministic timing control
  rt.attentionManager = createAttentionManager(rt, { clock })

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  async function callEndpoint(endpoint, payload = {}) {
    await rt.load()
    if (endpoint.startsWith('ctrl-')) {
      return rt.ctrlEndpoint(endpoint.slice('ctrl-'.length), payload)
    }
    throw new Error(`Unsupported test endpoint: ${endpoint}`)
  }

  return { home, ctx, rt, clock, deliveries, callEndpoint }
}

test('classifyAttention covers Urgent, Normal, and Silent rules accurately', () => {
  const now = Date.parse('2026-12-15T10:00:00+08:00')

  // Urgent tier
  assert.deepEqual(classifyAttention({ kind: 'approval' }, { now }), { tier: 'urgent', reason: 'blocking_approval' })
  assert.deepEqual(classifyAttention({ source: 'worker', kind: 'approval_requested', approvalId: 'apr-1' }, { now }), { tier: 'urgent', reason: 'blocking_approval' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'waiting_user' }, { now }), { tier: 'urgent', reason: 'waiting_user' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'failed' }, { now }), { tier: 'urgent', reason: 'worker_failure_or_blocked' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'blocked' }, { now }), { tier: 'urgent', reason: 'worker_failure_or_blocked' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'in_progress', circuitBreak: true }, { now }), { tier: 'urgent', reason: 'worker_failure_or_blocked' })
  assert.deepEqual(classifyAttention({ source: 'deadline', kind: 'overdue' }, { now }), { tier: 'urgent', reason: 'deadline_overdue' })
  assert.deepEqual(classifyAttention({ source: 'deadline', kind: 'upcoming', deadline: now + IMMINENT_DEADLINE_MS - 1000 }, { now }), { tier: 'urgent', reason: 'deadline_imminent' })
  assert.deepEqual(classifyAttention({ source: 'event_router', urgent: true }, { now }), { tier: 'urgent', reason: 'explicit_urgent' })

  // Normal tier
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'review' }, { now }), { tier: 'normal', reason: 'worker_review_or_done' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'done' }, { now }), { tier: 'normal', reason: 'worker_review_or_done' })
  assert.deepEqual(classifyAttention({ source: 'worker', status: 'waiting_user', decisionCardId: 'dc-1' }, { now }), { tier: 'normal', reason: 'decision_card' })
  assert.deepEqual(classifyAttention({ source: 'event_router', kind: 'inbound_event' }, { now }), { tier: 'normal', reason: 'inbound_event' })
  assert.deepEqual(classifyAttention({ source: 'deadline', kind: 'upcoming', deadline: now + IMMINENT_DEADLINE_MS + 60_000 }, { now }), { tier: 'normal', reason: 'deadline_upcoming' })

  // Silent tier
  assert.deepEqual(classifyAttention({ source: 'deadline', kind: 'stalled' }, { now }), { tier: 'silent', reason: 'stalled_patrol' })
  assert.deepEqual(classifyAttention({ source: 'scheduled_workflow', status: 'done' }, { now }), { tier: 'silent', reason: 'routine_workflow_done' })
  assert.deepEqual(classifyAttention({ source: 'worker', triggerKind: 'schedule', status: 'done' }, { now }), { tier: 'silent', reason: 'routine_workflow_done' })
  assert.deepEqual(classifyAttention({ priority: 'low', status: 'done' }, { now }), { tier: 'silent', reason: 'low_priority_done' })
})

test('isQuietHours handles overnight wrap, daytime windows, edge minutes, and disabled state', () => {
  const overnight = { quietHoursEnabled: true, quietStart: '23:00', quietEnd: '08:00', timeZone: 'Asia/Shanghai' }
  assert.equal(isQuietHours(Date.parse('2026-12-15T22:59:00+08:00'), overnight), false)
  assert.equal(isQuietHours(Date.parse('2026-12-15T23:00:00+08:00'), overnight), true)
  assert.equal(isQuietHours(Date.parse('2026-12-16T02:30:00+08:00'), overnight), true)
  assert.equal(isQuietHours(Date.parse('2026-12-16T07:59:00+08:00'), overnight), true)
  assert.equal(isQuietHours(Date.parse('2026-12-16T08:00:00+08:00'), overnight), false)

  const daytime = { quietHoursEnabled: true, quietStart: '12:00', quietEnd: '14:00', timeZone: 'Asia/Shanghai' }
  assert.equal(isQuietHours(Date.parse('2026-12-15T11:59:00+08:00'), daytime), false)
  assert.equal(isQuietHours(Date.parse('2026-12-15T12:00:00+08:00'), daytime), true)
  assert.equal(isQuietHours(Date.parse('2026-12-15T13:59:00+08:00'), daytime), true)
  assert.equal(isQuietHours(Date.parse('2026-12-15T14:00:00+08:00'), daytime), false)

  assert.equal(isQuietHours(Date.parse('2026-12-15T12:30:00+08:00'), { ...daytime, quietStart: '12:00', quietEnd: '12:00' }), false)
  assert.equal(isQuietHours(Date.parse('2026-12-15T01:00:00+08:00'), { ...overnight, quietHoursEnabled: false }), false)
})

test('Quiet Hours penetrates urgent blockers while deferring non-urgent updates into morning briefing', async (t) => {
  const h = createFullHarness(t, { clockNow: () => Date.parse('2026-12-15T23:30:00+08:00') })
  await h.rt.load()

  await h.rt.attentionManager.setPrefs({
    quietHoursEnabled: true,
    quietStart: '23:00',
    quietEnd: '08:00',
    timeZone: 'Asia/Shanghai',
    cooldownMinutes: 30,
  })
  // Prefs saved in state.json without creating tickets.sqlite
  assert.equal(existsSync(join(h.home, 'tickets.sqlite')), false)

  let deliverCount = 0
  const urgentRes = await h.rt.attentionManager.route({
    source: 'worker',
    kind: 'approval',
    approvalId: 'apr-99',
    ticketId: 't-1',
    botId: 'm1',
    title: 'Deploy approval',
    eventKey: 'approval:apr-99',
  }, {
    deliver: async () => {
      deliverCount += 1
      return true
    },
  })
  assert.equal(urgentRes.tier, 'urgent')
  assert.equal(urgentRes.shouldPush, true)
  assert.equal(urgentRes.delivered, true)
  assert.equal(deliverCount, 1)

  // Non-urgent review / done / mail with wakeChiefInChat MUST be deferred in Quiet Hours
  const deferredReview = await h.rt.attentionManager.route({
    source: 'worker',
    kind: 'review',
    status: 'review',
    ticketId: 't-2',
    botId: 'm1',
    title: 'Docs review ready',
    summary: 'Updated README',
    eventKey: 'worker:t-2:review',
    wakeChiefInChat: true,
  }, {
    deliver: async () => {
      deliverCount += 1
      return true
    },
  })
  assert.equal(deferredReview.tier, 'silent')
  assert.equal(deferredReview.originalTier, 'normal')
  assert.equal(deferredReview.reason, 'quiet_hours_deferred')
  assert.equal(deferredReview.delivered, false)
  assert.equal(deferredReview.shouldPush, false)
  assert.equal(deliverCount, 1, 'non-urgent update did not wake Chief during quiet hours')

  const briefing = h.rt.ctrlBriefing.getUnifiedBriefing({ botId: 'm1' })
  assert.equal(briefing.hasContent, true)
  assert.equal(briefing.attentionItems.length, 1)
  assert.match(briefing.markdown, /静默归档动态/)
  assert.match(briefing.markdown, /Docs review ready/)

  h.rt.ctrlBriefing.markDelivered({ date: briefing.date, sessionId: 'm1' })
  assert.equal(h.rt.attentionManager.listBriefingItems({ botId: 'm1' }).length, 0)
})

test('Anti-spam cooldown merges repeated events within window and allows distinct/approval/post-cooldown events', async (t) => {
  const h = createFullHarness(t, { clockNow: () => Date.parse('2026-12-15T14:00:00+08:00') })
  await h.rt.load()

  let deliverCount = 0
  const send = () => {
    deliverCount += 1
    return true
  }

  const first = await h.rt.attentionManager.route({
    source: 'deadline',
    kind: 'overdue',
    ticketId: 't-over',
    botId: 'm1',
    title: 'Overdue Task',
    summary: 'Overdue by 5m',
    eventKey: 'deadline:t-over:overdue',
  }, { deliver: send })
  assert.equal(first.tier, 'urgent')
  assert.equal(first.delivered, true)
  assert.equal(deliverCount, 1)

  // Repeat at +5m -> throttled into silentQueue
  h.clock.advance(5 * 60_000)
  const rep1 = await h.rt.attentionManager.route({
    source: 'deadline',
    kind: 'overdue',
    ticketId: 't-over',
    botId: 'm1',
    title: 'Overdue Task',
    summary: 'Overdue by 10m',
    eventKey: 'deadline:t-over:overdue',
  }, { deliver: send })
  assert.equal(rep1.tier, 'silent')
  assert.equal(rep1.throttled, true)
  assert.equal(rep1.reason, 'cooldown_throttled')
  assert.equal(rep1.delivered, false)
  assert.equal(deliverCount, 1)

  // Repeat again at +10m -> merges occurrences on same silent item (no duplicate)
  h.clock.advance(5 * 60_000)
  const rep2 = await h.rt.attentionManager.route({
    source: 'deadline',
    kind: 'overdue',
    ticketId: 't-over',
    botId: 'm1',
    title: 'Overdue Task',
    summary: 'Overdue by 15m',
    eventKey: 'deadline:t-over:overdue',
  }, { deliver: send })
  assert.equal(rep2.throttled, true)
  const silentItems = h.rt.attentionManager.listBriefingItems({ botId: 'm1' })
  assert.equal(silentItems.length, 1)
  assert.equal(silentItems[0].occurrences, 2)

  // Blocking approval or distinct key never suppressed
  const apr = await h.rt.attentionManager.route({
    source: 'worker',
    kind: 'approval',
    approvalId: 'apr-2',
    eventKey: 'deadline:t-over:overdue',
  }, { deliver: send })
  assert.equal(apr.tier, 'urgent')
  assert.equal(apr.throttled, false)
  assert.equal(deliverCount, 2)

  // Advance past 30m cooldown from last urgent delivery -> delivers again
  h.clock.advance(31 * 60_000)
  const afterCooldown = await h.rt.attentionManager.route({
    source: 'deadline',
    kind: 'overdue',
    ticketId: 't-over',
    botId: 'm1',
    title: 'Overdue Task',
    summary: 'Overdue by 40m',
    eventKey: 'deadline:t-over:overdue',
  }, { deliver: send })
  assert.equal(afterCooldown.tier, 'urgent')
  assert.equal(afterCooldown.throttled, false)
  assert.equal(deliverCount, 3)
})

test('panel-api ctrl-attention-* endpoints and lazy tickets.sqlite invariant work end-to-end', async (t) => {
  const h = createFullHarness(t, { clockNow: () => Date.parse('2026-12-15T15:00:00+08:00') })
  await h.rt.load()

  // Standalone Normal update lands in notices without creating tickets.sqlite
  await h.rt.attentionManager.route({
    source: 'worker',
    kind: 'done',
    status: 'done',
    ticketId: 't-done-1',
    botId: 'm1',
    title: 'Background Audit Complete',
    summary: 'All checks passed cleanly.',
    eventKey: 'worker:t-done-1:done',
  })

  // Ticket-represented update does not double-count into notices
  await h.rt.attentionManager.route({
    source: 'worker',
    kind: 'review',
    status: 'review',
    ticketId: 't-rev-1',
    botId: 'm1',
    title: 'Represented Review',
    eventKey: 'worker:t-rev-1:review',
    representedBy: 'ticket',
  })

  const inbox1 = await h.callEndpoint('ctrl-inbox')
  assert.equal(inbox1.counts.notices, 1)
  assert.equal(inbox1.total, 1)
  assert.equal(inbox1.notices[0].title, 'Background Audit Complete')
  assert.equal(existsSync(join(h.home, 'tickets.sqlite')), false, 'lazy tickets.sqlite preserved')

  const updated = await h.callEndpoint('ctrl-attention-set', {
    quietHoursEnabled: true,
    quietStart: '22:30',
    quietEnd: '07:30',
    cooldownMinutes: 15,
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.prefs.quietHoursEnabled, true)
  assert.equal(updated.prefs.cooldownMinutes, 15)

  await assert.rejects(
    () => h.callEndpoint('ctrl-attention-set', { quietStart: '99:99' }),
    err => err?.code === 'bot/invalid',
  )

  const ackRes = await h.callEndpoint('ctrl-attention-ack', { id: inbox1.notices[0].id })
  assert.equal(ackRes.acked, 1)
  assert.equal(ackRes.remaining, 0)
  assert.equal(existsSync(join(h.home, 'tickets.sqlite')), false)
})

test('deadlineWatcher routes stalled silently into briefing while overdue wakes Chief', async (t) => {
  const realBase = Date.now()
  const h = createFullHarness(t, { clockNow: () => realBase })
  await h.rt.load()
  const store = h.rt.openTicketStore()
  const baseNow = h.clock.now()

  const tStalled = store.create({
    title: 'Stalled Background Spec',
    goal: 'Idle in progress',
    status: 'in_progress',
    ownerBotId: 'm1',
    createdByBotId: 'm1',
    now: baseNow,
  })
  const tOverdue = store.create({
    title: 'Urgent Release Cutoff',
    goal: 'Ship release',
    status: 'open',
    ownerBotId: 'm1',
    createdByBotId: 'm1',
    deadline: baseNow + 30 * 60_000,
    now: baseNow,
  })

  // Advance +3h: tStalled crosses 2h stale (Silent), tOverdue is 2.5h overdue (Urgent)
  const scanAt = baseNow + 3 * 3_600_000
  const scanRes = await h.rt.deadlineWatcher.scanOnce({ now: scanAt })
  assert.equal(scanRes.reminded.length, 2)
  assert.equal(h.deliveries.length, 1, 'only overdue wakes Chief')
  assert.match(h.deliveries[0].text, new RegExp(tOverdue.id))
  assert.doesNotMatch(h.deliveries[0].text, new RegExp(tStalled.id))

  const silentItems = h.rt.attentionManager.listBriefingItems({ botId: 'm1' })
  assert.equal(silentItems.length, 1)
  assert.equal(silentItems[0].ticketId, tStalled.id)
  assert.equal(silentItems[0].reason, 'stalled_patrol')
})

test('property check: invariants hold across 100 randomized routing sequences', async (t) => {
  const h = createFullHarness(t, { clockNow: () => Date.parse('2026-12-15T00:00:00+08:00') })
  await h.rt.load()
  await h.rt.attentionManager.setPrefs({
    quietHoursEnabled: true,
    quietStart: '23:00',
    quietEnd: '08:00',
    timeZone: 'Asia/Shanghai',
    cooldownMinutes: 30,
  })

  let seed = 1337
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }

  const samples = [
    { source: 'worker', kind: 'approval', approvalId: 'a-1' },
    { source: 'worker', status: 'waiting_user' },
    { source: 'worker', status: 'review', wakeChiefInChat: true },
    { source: 'worker', status: 'done' },
    { source: 'deadline', kind: 'stalled' },
    { source: 'event_router', kind: 'inbound_event', wakeChiefInChat: true },
  ]

  for (let i = 0; i < 100; i += 1) {
    const base = samples[i % samples.length]
    const hourOffset = Math.floor(nextRand() * 24)
    const now = Date.parse('2026-12-15T00:00:00+08:00') + hourOffset * 3_600_000 + (i * 60_000)
    const keyBucket = Math.floor(nextRand() * 12)
    const event = {
      ...base,
      ...(base.approvalId ? { approvalId: `a-${i}` } : {}),
      title: `Prop-${i}`,
      eventKey: base.approvalId ? `approval:a-${i}` : `bucket:${keyBucket}`,
    }

    let deliveredFlag = false
    const res = await h.rt.attentionManager.route(event, {
      now,
      deliver: async () => {
        deliveredFlag = true
        return true
      },
    })

    if (event.kind === 'approval') {
      assert.equal(res.tier, 'urgent', `approval ${i} must stay urgent`)
      assert.equal(res.shouldPush, true)
      assert.equal(res.delivered, true)
      assert.equal(deliveredFlag, true)
    }

    const quietNow = isQuietHours(now, h.rt.attentionManager.getPrefs(), 'Asia/Shanghai')
    if (quietNow && res.originalTier !== 'urgent') {
      assert.equal(deliveredFlag, false, `non-urgent ${i} must never wake Chief in quiet hours`)
      assert.equal(res.shouldPush, false)
    }

    const snap = h.rt.attentionManager.snapshot({ now })
    assert.ok(snap.silentItems.length <= MAX_SILENT_ITEMS)
    assert.ok(snap.unreadNotices.length <= MAX_NORMAL_NOTICES)

    const silentKeys = snap.silentItems.map(x => x.eventKey).filter(Boolean)
    assert.equal(silentKeys.length, new Set(silentKeys).size, 'no duplicate active eventKeys in silentQueue')
    const noticeKeys = snap.unreadNotices.map(x => x.eventKey).filter(Boolean)
    assert.equal(noticeKeys.length, new Set(noticeKeys).size, 'no duplicate active eventKeys in normalNotices')
  }
})
