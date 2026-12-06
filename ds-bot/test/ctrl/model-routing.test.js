import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { isQuotaOrRateLimitError } from '../../src/host/ctrl/model-routing.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', model: 'deepseek/deepseek-chat', createdAt: 1 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function setupHarness(t, {
  workerHandler,
  reviewerHandler,
  defaultBotModel = 'deepseek/deepseek-chat',
  providers = [
    { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }, { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' }] },
    { id: 'coding', name: 'Coding Plan', models: [{ id: 'coder-pro', name: 'Coder Pro' }, { id: 'fast-mini', name: 'Fast Mini' }] },
    { id: 'anthropic', name: 'Anthropic', models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }] },
  ],
  ctrlConfig = {},
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-model-routing-'))
  const teamWorkspace = join(home, 'workspace')
  mkdirSync(teamWorkspace, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, workspaceId: 'ws-team' }))

  const workspaces = new Map([['ws-team', { id: 'ws-team', path: teamWorkspace }]])
  const liveAgents = new Map()
  const createdSessions = []
  const chiefDeliveries = []
  const modelCalls = []

  const ctx = fakeContext({
    services: {
      agentPresets: { list: async () => [{ id: 'standard' }] },
      agents: {
        list: () => [...liveAgents.values()],
        get: id => liveAgents.get(id),
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      },
    },
  })

  ctx.llm = {
    listProviders: () => providers.map(p => ({ id: p.id, name: p.name })),
    listModels: async (providerId) => {
      const found = providers.find(p => p.id === providerId)
      return found ? found.models : []
    },
    resolveModelInfo: async () => undefined,
  }

  function ensureAgent(sessionId, { origin, cwd, parentSession } = {}) {
    if (liveAgents.has(sessionId)) return liveAgents.get(sessionId)
    const headerObj = {
      id: sessionId,
      cwd: cwd ?? teamWorkspace,
      ...(origin !== undefined ? { origin } : {}),
      ...(parentSession !== undefined ? { parentSession } : {}),
    }
    const scoped = new Map()
    const modelSelections = []
    let idleWaiters = []
    let busy = false

    const agent = {
      id: sessionId,
      session: { id: sessionId, header: headerObj, deriveMessages: () => [] },
      modelSelections,
      model: {
        select: (sel) => {
          modelSelections.push(sel)
          modelCalls.push({ sessionId, sel })
        },
      },
      ctx: {
        tools: {
          register: (def) => {
            scoped.set(def.name, def)
            return () => scoped.delete(def.name)
          },
          restrict: () => () => {},
        },
        effect: fn => (typeof fn === 'function' ? fn() : undefined),
        on: () => () => {},
      },
      async whenIdle() {
        if (!busy) return
        await new Promise(resolve => idleWaiters.push(resolve))
      },
      cancel() {
        busy = false
        for (const res of idleWaiters.splice(0)) res()
      },
      followup(message) {
        if (sessionId === 'm1') {
          chiefDeliveries.push({ sessionId, message })
          return
        }
        busy = true
        const runTurn = async () => {
          const emitEvent = (type, data) => {
            for (const listener of ctx.listeners.get('session/event') ?? []) {
              if (listener.length >= 2) listener(agent.session, { type, data })
            }
          }
          const callTool = async (name, args) => {
            const toolDef = scoped.get(name) ?? rt.teamTools.find(item => item.name === name)
            if (!toolDef) throw new Error(`Tool ${name} not available on ${sessionId}`)
            return await toolDef.execute(args, { agent, name, callId: `call-${name}` })
          }
          try {
            const isReviewer = sessionId.startsWith('reviewer-')
            const handler = isReviewer ? reviewerHandler : workerHandler
            if (typeof handler === 'function') {
              await handler({ sessionId, agent, message, callTool, emitEvent, selectedModel: modelSelections.at(-1) })
            }
          } finally {
            busy = false
            for (const res of idleWaiters.splice(0)) res()
          }
        }
        queueMicrotask(() => { void runTurn() })
      },
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async (path) => {
        const ws = { id: `ws-${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async (opts) => {
        createdSessions.push(opts)
        const sid = opts.sessionId ?? `s-${createdSessions.length}`
        ensureAgent(sid, { origin: opts.origin, cwd: opts.cwd, parentSession: opts.parentSession })
        return { sessionId: sid }
      },
      resolveAgent: async sessionId => ({ agent: ensureAgent(sessionId) }),
      selectModel: async () => ({}),
    },
    sessionTitle: { rename: () => {} },
    sessions: { flush: async () => {} },
  })

  ensureAgent('m1')
  const rt = createRuntime(ctx, { home, memory: false, ctrl: { effectPollMs: 30, ...ctrlConfig } })
  rt.desiredModel = async () => defaultBotModel
  rt.ensureCapabilities = async () => {}
  rt.deliver = async ({ toId, fromName, text, role }) => {
    chiefDeliveries.push({ toId, fromName, text, role })
    return `ex-${chiefDeliveries.length}`
  }

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const runTool = (name, args, botId = 'm1') => {
    const tool = rt.teamTools.find(item => item.name === name)
    assert.ok(tool, `expected tool ${name}`)
    return tool.execute(args, { agent: ensureAgent(botId), name, callId: `call-${name}` })
  }

  return { home, teamWorkspace, ctx, rt, runTool, modelCalls, chiefDeliveries, createdSessions }
}

async function waitForTicketStatus(rt, ticketId, predicate, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (rt.hasTicketStore()) {
      const ticket = rt.openTicketStore().get(ticketId)
      if (ticket && predicate(ticket)) return ticket
    }
    await new Promise(r => setTimeout(r, 20))
  }
  const latest = rt.hasTicketStore() ? rt.openTicketStore().get(ticketId) : undefined
  throw new Error(`Timed out waiting for ticket ${ticketId}; status=${latest?.status}`)
}

test('panel-api ctrl-models-get preserves lazy tickets.sqlite, validates ctrl-models-set, and persists across restart', async (t) => {
  const { home, ctx, rt } = setupHarness(t)
  const dbPath = join(home, 'tickets.sqlite')

  assert.equal(existsSync(dbPath), false)
  const initial = await rt.ctrlEndpoint('models-get')
  assert.equal(existsSync(dbPath), false, 'ctrl-models-get must not eagerly create tickets.sqlite')
  assert.equal(initial.config.workerDefault, '')
  assert.equal(initial.config.reviewerDefault, '')
  assert.equal(initial.config.fallback, '')
  assert.equal(initial.models.some(m => m.ref === 'coding/coder-pro'), true)

  await assert.rejects(
    () => rt.ctrlEndpoint('models-set', { unknownField: 'x' }),
    err => err?.code === 'bot/invalid',
  )
  await assert.rejects(
    () => rt.ctrlEndpoint('models-set', { workerDefault: 'nonexistent/model' }),
    err => err?.code === 'bot/invalid',
  )
  await assert.rejects(
    () => rt.ctrlEndpoint('models-set', { directions: { invalid_dir: { model: 'coding/coder-pro' } } }),
    err => err?.code === 'bot/invalid',
  )

  const saved = await rt.ctrlEndpoint('models-set', {
    workerDefault: 'coding/coder-pro',
    reviewerDefault: 'anthropic/claude-sonnet',
    fallback: 'deepseek/deepseek-chat',
    directions: {
      coding: { model: 'coding/coder-pro', note: 'Primary coding plan model' },
      fast: { model: 'coding/fast-mini', note: 'Quick summaries' },
    },
  })
  assert.equal(saved.ok, true)
  assert.equal(existsSync(dbPath), true)
  assert.equal(saved.config.workerDefault, 'coding/coder-pro')
  assert.equal(saved.config.directions.coding.note, 'Primary coding plan model')

  // Simulate restart with fresh runtime against the same home directory.
  const ctx2 = fakeContext({ services: { agentPresets: { list: async () => [{ id: 'standard' }] } } })
  ctx2.llm = ctx.llm
  const rt2 = createRuntime(ctx2, { home, memory: false })
  try {
    const reloaded = await rt2.ctrlEndpoint('models-get')
    assert.equal(reloaded.config.workerDefault, 'coding/coder-pro')
    assert.equal(reloaded.config.reviewerDefault, 'anthropic/claude-sonnet')
    assert.equal(reloaded.config.fallback, 'deepseek/deepseek-chat')
    assert.equal(reloaded.config.directions.coding.model, 'coding/coder-pro')
    assert.equal(reloaded.config.directions.fast.model, 'coding/fast-mini')
  } finally {
    await ctx2.dispose()
  }
})

test('list_bot_models appends direction recommendations only when configured', async (t) => {
  const { rt, runTool } = setupHarness(t)

  const plainText = await runTool('list_bot_models', {})
  assert.equal(plainText.includes('Task-direction model recommendations'), false)

  await rt.ctrlEndpoint('models-set', {
    workerDefault: 'coding/coder-pro',
    directions: {
      coding: { model: 'coding/coder-pro', note: 'Use for TypeScript & Node tasks' },
      research: { model: 'deepseek/deepseek-reasoner', note: 'Deep multi-step analysis' },
    },
  })

  const enriched = await runTool('list_bot_models', {})
  assert.equal(enriched.includes('Task-direction model recommendations'), true)
  assert.equal(enriched.includes('workerDefault=coding/coder-pro'), true)
  assert.equal(enriched.includes('coding: coding/coder-pro — Use for TypeScript & Node tasks'), true)
  assert.equal(enriched.includes('research: deepseek/deepseek-reasoner — Deep multi-step analysis'), true)
})

test('resolve priority: explicit model > direction profile > workerDefault > ownerBot, and heterogeneous reviewer override', async (t) => {
  const selectedBySession = new Map()
  const { rt, runTool } = setupHarness(t, {
    workerHandler: async ({ sessionId, selectedModel, callTool }) => {
      selectedBySession.set(sessionId, `${selectedModel?.provider}/${selectedModel?.model}`)
      await callTool('ticket_report', { status: 'review', summary: 'Worker completed' })
    },
    reviewerHandler: async ({ sessionId, selectedModel, callTool }) => {
      selectedBySession.set(sessionId, `${selectedModel?.provider}/${selectedModel?.model}`)
      await callTool('ticket_report', { status: 'review', summary: 'Reviewer approved' })
    },
  })

  const mkTicket = async (title) => {
    const out = await runTool('ticket_create', {
      title,
      goal: `Goal for ${title}`,
      acceptance: 'independent_review: Verify output quality\nauto_complete: true',
    })
    return /tkt-[a-f0-9]+/.exec(out)[0]
  }

  // 1. Nothing configured -> Worker & Reviewer both inherit ownerBot (deepseek/deepseek-chat)
  const t1 = await mkTicket('Fallback ownerBot')
  await runTool('ticket_dispatch', { id: t1, prompt: 'Run 1' })
  await waitForTicketStatus(rt, t1, tk => tk.status === 'review')
  const asg1 = rt.openTicketStore().listAssignments({ ticketId: t1 })[0]
  assert.equal(selectedBySession.get(`worker-${t1}-${asg1.id}`), 'deepseek/deepseek-chat')
  assert.equal(selectedBySession.get(`reviewer-${t1}-${asg1.id}`), 'deepseek/deepseek-chat')

  // Configure role defaults + direction presets
  await rt.ctrlEndpoint('models-set', {
    workerDefault: 'coding/coder-pro',
    reviewerDefault: 'anthropic/claude-sonnet',
    directions: {
      fast: { model: 'coding/fast-mini', note: 'Fast path' },
      research: { model: 'deepseek/deepseek-reasoner', note: 'Deep research' },
    },
  })

  // 2. workerDefault + reviewerDefault (no profile, no explicit model)
  const t2 = await mkTicket('Role defaults')
  await runTool('ticket_dispatch', { id: t2, prompt: 'Run 2' })
  await waitForTicketStatus(rt, t2, tk => tk.status === 'review')
  const asg2 = rt.openTicketStore().listAssignments({ ticketId: t2 })[0]
  assert.equal(selectedBySession.get(`worker-${t2}-${asg2.id}`), 'coding/coder-pro')
  assert.equal(selectedBySession.get(`reviewer-${t2}-${asg2.id}`), 'anthropic/claude-sonnet')

  // 3. direction alias beats workerDefault; reviewer remains heterogeneous reviewerDefault
  const t3 = await mkTicket('Direction override')
  await runTool('ticket_dispatch', { id: t3, prompt: 'Run 3', direction: 'research' })
  await waitForTicketStatus(rt, t3, tk => tk.status === 'review')
  const asg3 = rt.openTicketStore().listAssignments({ ticketId: t3 })[0]
  assert.equal(selectedBySession.get(`worker-${t3}-${asg3.id}`), 'deepseek/deepseek-reasoner')
  assert.equal(selectedBySession.get(`reviewer-${t3}-${asg3.id}`), 'anthropic/claude-sonnet')

  // 4. Explicit model beats direction profile; directions.reviewer beats reviewerDefault
  await rt.ctrlEndpoint('models-set', {
    directions: { reviewer: { model: 'deepseek/deepseek-reasoner', note: 'Dedicated reviewer' } },
  })
  const t4 = await mkTicket('Explicit beats profile')
  await runTool('ticket_dispatch', { id: t4, prompt: 'Run 4', profile: 'fast', model: 'coding/coder-pro' })
  await waitForTicketStatus(rt, t4, tk => tk.status === 'review')
  const asg4 = rt.openTicketStore().listAssignments({ ticketId: t4 })[0]
  assert.equal(selectedBySession.get(`worker-${t4}-${asg4.id}`), 'coding/coder-pro')
  assert.equal(selectedBySession.get(`reviewer-${t4}-${asg4.id}`), 'deepseek/deepseek-reasoner')

  // 5. Invalid direction rejected cleanly by tool schema
  await assert.rejects(
    () => runTool('ticket_dispatch', { id: t4, prompt: 'Bad dir', direction: 'unknown-dir' }),
    /"direction" must be one of/,
  )
})

test('profile persists across review rejection retries', async (t) => {
  const seenModels = []
  let attempt = 0
  const { rt, runTool, teamWorkspace } = setupHarness(t, {
    workerHandler: async ({ selectedModel, callTool }) => {
      attempt += 1
      seenModels.push(`${selectedModel?.provider}/${selectedModel?.model}`)
      if (attempt === 2) {
        writeFileSync(join(teamWorkspace, 'deliverable.txt'), 'ok', 'utf8')
      }
      await callTool('ticket_report', { status: 'review', summary: `Attempt ${attempt}` })
    },
  })

  await rt.ctrlEndpoint('models-set', {
    workerDefault: 'coding/coder-pro',
    directions: { fast: { model: 'coding/fast-mini', note: 'Fast' } },
  })

  const out = await runTool('ticket_create', {
    title: 'Retry preserves profile',
    goal: 'Create deliverable.txt',
    acceptance: 'file_nonempty: deliverable.txt',
  })
  const ticketId = /tkt-[a-f0-9]+/.exec(out)[0]

  await runTool('ticket_dispatch', { id: ticketId, prompt: 'Create file', profile: 'fast' })
  const finalTicket = await waitForTicketStatus(rt, ticketId, tk => tk.status === 'done')
  assert.equal(finalTicket.status, 'done')
  assert.deepEqual(seenModels, ['coding/fast-mini', 'coding/fast-mini'])
})

test('1-level quota/429 fallback retries once, merges usage, ignores non-quota errors, and stops after second 429', async (t) => {
  assert.equal(isQuotaOrRateLimitError('RATE_LIMITED: HTTP 429 Too Many Requests'), true)
  assert.equal(isQuotaOrRateLimitError('Insufficient quota exceeded'), true)
  assert.equal(isQuotaOrRateLimitError('SYNTAX_ERROR: Unexpected token'), false)

  let scenario = 'recover'
  const attempts = []
  const { rt, runTool, teamWorkspace } = setupHarness(t, {
    workerHandler: async ({ sessionId, selectedModel, callTool, emitEvent }) => {
      const ref = `${selectedModel?.provider}/${selectedModel?.model}`
      attempts.push({ sessionId, ref })
      emitEvent('step/end', { turn: 1, step: 1 })
      emitEvent('assistant/message', { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 50 } })

      if (scenario === 'recover') {
        if (!sessionId.endsWith('-fb')) {
          emitEvent('turn/end', { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429 rate limit exceeded' } } })
          return
        }
        writeFileSync(join(teamWorkspace, 'fb-ok.txt'), 'done', 'utf8')
        await callTool('ticket_report', { status: 'review', summary: 'Recovered on fallback' })
        return
      }

      if (scenario === 'non_quota') {
        emitEvent('turn/end', { reason: { kind: 'error', error: { code: 'INTERNAL_ERROR', message: 'unexpected server failure' } } })
        return
      }

      if (scenario === 'double_429') {
        emitEvent('turn/end', { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429 Too Many Requests' } } })
      }
    },
  })

  await rt.ctrlEndpoint('models-set', {
    workerDefault: 'coding/coder-pro',
    fallback: 'deepseek/deepseek-chat',
  })

  // 1. Recovers on 429 using fallback once and accumulates steps/tokens
  const out1 = await runTool('ticket_create', {
    title: 'Fallback recovery',
    goal: 'Write fb-ok.txt',
    acceptance: 'file_nonempty: fb-ok.txt',
  })
  const t1 = /tkt-[a-f0-9]+/.exec(out1)[0]
  await runTool('ticket_dispatch', { id: t1, prompt: 'Run' })
  const done1 = await waitForTicketStatus(rt, t1, tk => tk.status === 'done')
  assert.equal(done1.status, 'done')
  assert.deepEqual(attempts.map(a => a.ref), ['coding/coder-pro', 'deepseek/deepseek-chat'])
  const asg1 = rt.openTicketStore().listAssignments({ ticketId: t1 })[0]
  assert.equal(asg1.stepCount, 2)
  assert.equal(asg1.tokenUsage, 300)

  // 2. Non-quota error does NOT trigger fallback
  attempts.length = 0
  scenario = 'non_quota'
  const out2 = await runTool('ticket_create', { title: 'Non-quota error', goal: 'Fail cleanly' })
  const t2 = /tkt-[a-f0-9]+/.exec(out2)[0]
  await runTool('ticket_dispatch', { id: t2, prompt: 'Run' })
  const blocked2 = await waitForTicketStatus(rt, t2, tk => tk.status === 'blocked')
  assert.equal(blocked2.status, 'blocked')
  assert.equal(attempts.length, 1)

  // 3. Double 429 retries at most once, then blocks with diagnostic message
  attempts.length = 0
  scenario = 'double_429'
  const out3 = await runTool('ticket_create', { title: 'Double 429', goal: 'Stop after 1 retry' })
  const t3 = /tkt-[a-f0-9]+/.exec(out3)[0]
  await runTool('ticket_dispatch', { id: t3, prompt: 'Run' })
  const blocked3 = await waitForTicketStatus(rt, t3, tk => tk.status === 'blocked')
  assert.equal(blocked3.status, 'blocked')
  assert.equal(attempts.length, 2)
  assert.match(blocked3.blockers, /after fallback to deepseek\/deepseek-chat/)

  // 4. Fallback equal to primary model does NOT retry
  attempts.length = 0
  await rt.ctrlEndpoint('models-set', { workerDefault: 'deepseek/deepseek-chat', fallback: 'deepseek/deepseek-chat' })
  const out4 = await runTool('ticket_create', { title: 'Same fallback', goal: 'Skip redundant retry' })
  const t4 = /tkt-[a-f0-9]+/.exec(out4)[0]
  await runTool('ticket_dispatch', { id: t4, prompt: 'Run' })
  await waitForTicketStatus(rt, t4, tk => tk.status === 'blocked')
  assert.equal(attempts.length, 1)
})
