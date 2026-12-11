import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { deriveWorkflowStage } from '../../src/host/ctrl/panel-api.js'
import { TICKET_MILESTONE_PRODUCER } from '../../src/host/ctrl/memory-bridge.js'
import { formatElapsedCompact, stageMeta, summarizeWorkflowStrip } from '../../src/client/ctrl/workflow-helpers.js'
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

function createWorkflowHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-wf-ui-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const dshMemory = {
    contractVersion: 1,
    home,
    getCurrentLogicalDate: () => '2026-12-10',
    getMorningBriefing: () => ({
      date: '2026-12-10',
      scope: 'default',
      hasContent: true,
      alreadyDelivered: false,
      yesterday: null,
      buffer: {
        pending: [
          { id: 'buf-keep', logical_date: '2026-12-10', source_type: 'dream', target: 'profile', content: 'Prefer dark mode by default' },
          { id: 'buf-auto', logical_date: '2026-12-10', source_type: 'extracted', target: 'note', producer: TICKET_MILESTONE_PRODUCER, content: 'auto note' },
        ],
        approved: [],
        totalPending: 2,
        totalApproved: 0,
      },
      markdown: '',
    }),
  }

  const ctx = fakeContext()
  ctx.get = name => (name === 'dshMemory' ? dshMemory : undefined)
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home })

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  return { home, rt, ctx, call }
}

test('workflow UI client helpers format elapsed duration, stages, and strip summary cleanly', () => {
  assert.equal(formatElapsedCompact(0), '0s')
  assert.equal(formatElapsedCompact(42_000), '42s')
  assert.equal(formatElapsedCompact(185_000), '3m')
  assert.equal(formatElapsedCompact(5_400_000), '1h30m')

  assert.equal(stageMeta('worker_running').pulse, true)
  assert.equal(stageMeta('waiting_approval').tone, 'danger')
  assert.equal(stageMeta('done').tone, 'ok')

  const emptySummary = summarizeWorkflowStrip({ activeCount: 0, runningCount: 0, waitingCount: 0, items: [] })
  assert.equal(emptySummary.hasActive, false)
  assert.equal(emptySummary.lead, null)

  const activeSummary = summarizeWorkflowStrip({
    activeCount: 2,
    runningCount: 1,
    waitingCount: 1,
    items: [{ id: 't1', title: 'Audit repo', stage: 'worker_running' }],
  })
  assert.equal(activeSummary.hasActive, true)
  assert.equal(activeSummary.lead.id, 't1')
})

test('deriveWorkflowStage maps ticket/worker/approval precedence deterministically', () => {
  assert.equal(deriveWorkflowStage({ status: 'in_progress' }, { role: 'worker' }, { id: 'ap1' }), 'waiting_approval')
  assert.equal(deriveWorkflowStage({ status: 'in_progress' }, { role: 'reviewer' }, null), 'reviewing')
  assert.equal(deriveWorkflowStage({ status: 'review' }, null, null), 'reviewing')
  assert.equal(deriveWorkflowStage({ status: 'in_progress' }, null, null), 'worker_running')
  assert.equal(deriveWorkflowStage({ status: 'waiting_user' }, null, null), 'waiting_user')
  assert.equal(deriveWorkflowStage({ status: 'blocked' }, null, null), 'blocked')
  assert.equal(deriveWorkflowStage({ status: 'open' }, null, null), 'queued')
})

test('ctrl-workflows preserves lazy tickets.sqlite invariant when empty', async (t) => {
  const { home, call } = createWorkflowHarness(t)

  const state = (await call('state')).value
  assert.equal(state.ctrlWorkflows.activeCount, 0)
  assert.equal(state.ctrlWorkflows.runningCount, 0)
  assert.equal(state.ctrlWorkflows.waitingCount, 0)
  assert.equal(state.ctrlWorkflows.memoryPending.length, 1)
  assert.equal(state.ctrlWorkflows.memoryPending[0].id, 'buf-keep')

  const wf = (await call('ctrl-workflows')).value
  assert.equal(wf.activeCount, 0)
  assert.deepEqual(wf.workflows, [])
  assert.deepEqual(wf.recentCompleted, [])
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
})

test('ctrl-workflows aggregates active stages, assignment usage, artifacts, approvals, and completed items', async (t) => {
  const { rt, ctx, call } = createWorkflowHarness(t)
  await rt.load()
  const store = rt.openTicketStore()

  const tRun = store.create({ title: 'Build API', goal: 'Implement routes', ownerBotId: 'b2', createdByBotId: 'm1', status: 'in_progress' })
  const tRev = store.create({ title: 'Review Docs', goal: 'Check wording', ownerBotId: 'b2', createdByBotId: 'm1', status: 'review' })
  const tWait = store.create({ title: 'Confirm Scope', goal: 'Pick option', ownerBotId: 'm1', createdByBotId: 'm1', status: 'waiting_user', waitingOn: 'user decision' })
  const tBlock = store.create({ title: 'Fix Auth', goal: 'Token expired', ownerBotId: 'b2', createdByBotId: 'm1', status: 'blocked', blockers: 'missing key' })
  const tQueue = store.create({ title: 'Later Task', goal: 'Backlog', ownerBotId: 'b2', createdByBotId: 'm1', status: 'open' })
  const tDone = store.create({ title: 'Shipped Fix', goal: 'Already shipped', ownerBotId: 'b2', createdByBotId: 'm1', status: 'review' })

  const runAssign = store.createAssignment({ ticketId: tRun.id, triggerKind: 'dispatch', prompt: 'go' })
  store.startAssignment(runAssign.id, { workerSessionId: 'w-sess-1', now: Date.now() - 12_000 })

  const doneAssign = store.createAssignment({ ticketId: tDone.id, triggerKind: 'dispatch', prompt: 'ship' })
  store.startAssignment(doneAssign.id, { workerSessionId: 'w-sess-2', now: Date.now() - 50_000 })
  store.completeAssignment(doneAssign.id, {
    status: 'completed',
    reportStatus: 'done',
    reportSummary: 'All unit tests passed',
    reportArtifacts: ['artifact://log-1'],
    stepCount: 4,
    tokenUsage: 1450,
    now: Date.now() - 10_000,
  })
  store.update(tDone.id, { status: 'done' })

  // Hold a pending approval on Chief so waiting_approval path is exercised
  const approvalPromise = ctx.listeners.get('approval/request').reduceRight(
    (next, fn) => () => fn({ agent: { id: 'm1' }, callId: 'call-wf-1', toolName: 'pwsh', reason: 'Approve script run' }, next),
    () => new Promise(() => {}),
  )()

  const wfRes = (await call('ctrl-workflows')).value
  assert.equal(wfRes.activeCount, 5)
  assert.equal(wfRes.runningCount, 2)
  assert.equal(wfRes.waitingCount, 2)
  assert.equal(wfRes.approvals.length, 1)
  assert.equal(wfRes.memoryPending.length, 1)
  assert.equal(wfRes.workflows.find(w => w.id === tRun.id).stage, 'worker_running')
  assert.equal(wfRes.workflows.find(w => w.id === tRev.id).stage, 'reviewing')
  assert.equal(wfRes.workflows.find(w => w.id === tWait.id).stage, 'waiting_user')
  assert.equal(wfRes.workflows.find(w => w.id === tBlock.id).stage, 'blocked')
  assert.equal(wfRes.workflows.find(w => w.id === tQueue.id).stage, 'queued')

  assert.equal(wfRes.recentCompleted.length, 1)
  assert.equal(wfRes.recentCompleted[0].id, tDone.id)
  assert.equal(wfRes.recentCompleted[0].tokenUsage, 1450)
  assert.deepEqual(wfRes.recentCompleted[0].latestAssignment.artifacts, ['artifact://log-1'])

  // Read-only lock still permits ctrl-workflows reads
  rt.readOnly = () => 'locked elsewhere'
  const readOnlyRes = await call('ctrl-workflows')
  assert.equal(readOnlyRes.ok, true)
  rt.readOnly = () => undefined

  await call('approval-answer', { id: wfRes.approvals[0].id, choice: 'allow' })
  assert.equal(await approvalPromise, 'allowed-once')
})
