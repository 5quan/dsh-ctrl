import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { parseDecisionCardFromReport } from '../../src/host/ctrl/decision-cards.js'
import { shouldRunSpeculativePrework } from '../../src/host/ctrl/event-router.js'
import { isReadOnlyMandate, isToolAllowedInReadOnly } from '../../src/host/ctrl/mandate-guard.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Researcher', role: 'Research Analyst', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(fn(), `Timed out waiting after ${timeoutMs}ms`)
}

function setupPreworkHarness(t, { workerHandler, dshMemoryOverrides = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-prework-'))
  const teamWorkspace = join(home, 'workspace')
  mkdirSync(teamWorkspace, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, workspaceId: 'ws-team' }))

  const workspaces = new Map([['ws-team', { id: 'ws-team', path: teamWorkspace }]])
  const liveAgents = new Map()
  const restrictedToolsBySession = new Map()
  const scopedToolsBySession = new Map()
  const chiefDeliveries = []

  const dshMemory = {
    contractVersion: 1,
    getCurrentLogicalDate: () => '2026-12-10',
    matchEntities: () => ({ totalMatched: 0, matches: [], text: '', estimatedTokens: 0 }),
    matchLessons: () => ({ totalMatched: 0, matches: [], text: '', estimatedTokens: 0 }),
    submitBufferCandidate: async () => ({ ok: true, status: 'pending' }),
    getMorningBriefing: () => ({ hasContent: false, alreadyDelivered: true, buffer: { pending: [], approved: [] } }),
    markBriefingDelivered: () => ({ ok: true }),
    confirmBufferItems: async () => ({ ok: true }),
    ...dshMemoryOverrides,
  }

  let rt
  const ctx = fakeContext({
    services: {
      dshMemory,
      agentPresets: { list: async () => [{ id: 'standard' }] },
      agents: {
        list: () => [...liveAgents.values()],
        get: id => liveAgents.get(id),
      },
    },
  })

  function ensureAgent(sessionId, { origin, cwd, parentSession } = {}) {
    if (liveAgents.has(sessionId)) return liveAgents.get(sessionId)
    const scoped = new Map()
    const restricted = []
    scopedToolsBySession.set(sessionId, scoped)
    restrictedToolsBySession.set(sessionId, restricted)
    let idleWaiters = []
    let busy = false

    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { id: sessionId, cwd: cwd ?? teamWorkspace, origin, parentSession }, deriveMessages: () => [] },
      status: 'idle',
      model: { select: () => {} },
      ctx: {
        tools: {
          register: (toolDef) => {
            scoped.set(toolDef.name, toolDef)
            return () => { scoped.delete(toolDef.name) }
          },
          restrict: (filter) => {
            restricted.push(...(filter?.deny ?? []))
            return () => {}
          },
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
        if (sessionId === 'm1' || sessionId === 'b2') {
          chiefDeliveries.push({ toId: sessionId, text: String(message ?? '') })
          return
        }
        busy = true
        queueMicrotask(() => {
          void (async () => {
            try {
              const callTool = async (name, args) => {
                const toolDef = scoped.get(name) ?? rt.teamTools.find(item => item.name === name)
                if (!toolDef) throw new Error(`Tool ${name} not available on ${sessionId}`)
                return await toolDef.execute(args, { agent, name, callId: `call-${name}` })
              }
              if (workerHandler) {
                await workerHandler({ sessionId, message, callTool, restricted })
              }
            } finally {
              busy = false
              for (const res of idleWaiters.splice(0)) res()
            }
          })()
        })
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
        const sid = opts.sessionId ?? `wk-${liveAgents.size + 1}`
        ensureAgent(sid, { origin: opts.origin, cwd: opts.cwd, parentSession: opts.parentSession })
        return { sessionId: sid }
      },
      resolveAgent: async sessionId => ({ agent: ensureAgent(sessionId) }),
      selectModel: async () => ({ selected: { provider: 'deepseek', model: 'deepseek-chat' } }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  ensureAgent('m1')
  ensureAgent('b2')

  rt = createRuntime(ctx, { home, memory: false, ctrl: { effectPollMs: 50 } })
  rt.desiredModel = async () => 'deepseek/deepseek-chat'
  rt.ensureCapabilities = async () => {}
  rt.deliver = async (payload) => {
    chiefDeliveries.push(payload)
    return `ex-${chiefDeliveries.length}`
  }

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return { rt, restrictedToolsBySession, chiefDeliveries }
}

test('read_only mandate helper enforces shell/write denial', () => {
  assert.equal(isReadOnlyMandate('read_only'), true)
  assert.equal(isReadOnlyMandate('readOnly: true'), true)
  assert.equal(isReadOnlyMandate('build'), false)
  assert.equal(isToolAllowedInReadOnly('read_file'), true)
  assert.equal(isToolAllowedInReadOnly('grep'), true)
  assert.equal(isToolAllowedInReadOnly('ticket_report'), true)
  assert.equal(isToolAllowedInReadOnly('pwsh'), false)
  assert.equal(isToolAllowedInReadOnly('bash'), false)
  assert.equal(isToolAllowedInReadOnly('write_file'), false)
  assert.equal(isToolAllowedInReadOnly('edit_file'), false)
})

test('shouldRunSpeculativePrework matches speculative or configured pre-work events', () => {
  assert.equal(shouldRunSpeculativePrework({ source: 'mail', text: 'hello' }), false)
  assert.equal(shouldRunSpeculativePrework({ source: 'mail', speculative: true, text: 'check' }), true)
  assert.equal(shouldRunSpeculativePrework({ source: 'calendar', text: '明天 10 点评审会' }, { enabled: true }), true)
  assert.equal(shouldRunSpeculativePrework({ source: 'github', text: 'New issue opened' }, { enabled: true }), true)
  assert.equal(shouldRunSpeculativePrework({ source: 'mail', text: '明天上午10点会议议程' }, { enabled: true }), true)
})

test('parseDecisionCardFromReport extracts fenced JSON options and falls back cleanly', () => {
  const structured = parseDecisionCardFromReport({
    summary: '调研完成：\n```json\n{"title":"评审会准备","summary":"已核对历史记录与改动","recommendedOptionId":"opt_a","options":[{"id":"opt_a","label":"先发会议纪要草案","action":"draft_reply","detail":"带出风险点"},{"id":"opt_b","label":"直接立修复工单","action":"create_ticket","detail":"新建修复任务"}],"evidence":["src/a.js:12"]}\n```',
    artifacts: ['brief.md'],
  }, { id: 'tk-1', goal: '准备会议' }, { eventSource: 'calendar', eventSender: 'alice@example.com' })

  assert.equal(structured.title, '评审会准备')
  assert.equal(structured.recommendedOptionId, 'opt_a')
  assert.equal(structured.options.length, 2)
  assert.deepEqual(structured.evidence, ['src/a.js:12'])
  assert.equal(structured.sender, 'alice@example.com')

  const fallback = parseDecisionCardFromReport({ summary: '查明了根因在超时配置。' }, { id: 'tk-2', title: '[预调研] 接口超时', goal: '排查' })
  assert.equal(fallback.title, '接口超时')
  assert.equal(fallback.options.length, 3)
  assert.equal(fallback.options[0].action, 'draft_reply')
  assert.equal(fallback.options[1].action, 'create_ticket')
  assert.equal(fallback.options[2].action, 'dismiss')
})

test('speculative pre-work dispatches read_only worker, restricts write/shell tools, creates card, and resolves all 3 actions', async (t) => {
  const { rt, restrictedToolsBySession, chiefDeliveries } = setupPreworkHarness(t, {
    workerHandler: async ({ callTool }) => {
      await callTool('ticket_report', {
        status: 'review',
        summary: '```json\n{"title":"明天 10 点技术评审","summary":"已翻阅近期记录，发现 2 个遗留兼容坑。","recommendedOptionId":"opt_draft","options":[{"id":"opt_draft","label":"方案 A：起草同步回复","action":"draft_reply","detail":"先说明兼容风险"},{"id":"opt_ticket","label":"方案 B：开修复工单","action":"create_ticket","detail":"直接修复兼容问题"},{"id":"opt_skip","label":"暂不处理","action":"dismiss"}],"evidence":["memory#12","worker-executor.js"]}\n```',
      })
    },
  })

  for (let i = 1; i <= 3; i += 1) {
    const res = await rt.eventRouter.ingestEvent({
      source: 'calendar',
      speculative: true,
      eventId: `cal-${i}`,
      sender: 'pm@example.com',
      subject: `评审会 #${i}`,
      text: `明天 10 点讨论评审议题 #${i}`,
      suggestedWorkerBotId: 'b2',
    })
    assert.equal(res.handled, true)
    assert.equal(res.action, 'dispatched_speculative_prework')
    assert.ok(res.ticketId)
  }

  await waitUntil(() => rt.decisionCards.list({ status: 'pending' }).length === 3, 5000)

  const deniedAny = [...restrictedToolsBySession.values()].some(
    list => list.includes('pwsh') && list.includes('bash') && list.includes('write_file') && list.includes('edit_file'),
  )
  assert.equal(deniedAny, true)

  const cards = rt.decisionCards.list({ status: 'pending' })
  assert.equal(cards.length, 3)

  const inbox = await rt.ctrlEndpoint('inbox', {})
  assert.equal(inbox.counts.decisions, 3)
  assert.equal(inbox.decisionCards.length, 3)

  const workflows = await rt.ctrlEndpoint('workflows', {})
  assert.equal(workflows.decisionCards.length, 3)

  const listRes = await rt.ctrlEndpoint('decision-cards', { status: 'pending' })
  assert.equal(listRes.cards.length, 3)

  const beforeDeliveries = chiefDeliveries.length

  // 1) Resolve first card with draft_reply -> delivers to Chief, no new ticket
  const r1 = await rt.ctrlEndpoint('decision-resolve', { id: cards[0].id, optionId: 'opt_draft' })
  assert.equal(r1.ok, true)
  assert.equal(r1.action, 'draft_reply')
  assert.equal(chiefDeliveries.length, beforeDeliveries + 1)
  assert.match(chiefDeliveries.at(-1).text, /起草回复草稿/)
  assert.equal(rt.openTicketStore().get(cards[0].ticketId)?.status, 'done')

  // 2) Resolve second card with create_ticket -> creates open follow-up ticket + notifies Chief
  const r2 = await rt.ctrlEndpoint('decision-resolve', { id: cards[1].id, optionId: 'opt_ticket' })
  assert.equal(r2.ok, true)
  assert.equal(r2.action, 'create_ticket')
  assert.ok(r2.createdTicket?.id)
  assert.equal(rt.openTicketStore().get(r2.createdTicket.id)?.status, 'open')
  assert.equal(chiefDeliveries.length, beforeDeliveries + 2)

  // 3) Resolve third card with dismiss -> dismissed, no extra delivery
  const r3 = await rt.ctrlEndpoint('decision-resolve', { id: cards[2].id, optionId: 'opt_skip' })
  assert.equal(r3.ok, true)
  assert.equal(r3.action, 'dismiss')
  assert.equal(rt.decisionCards.get(cards[2].id)?.status, 'dismissed')
  assert.equal(chiefDeliveries.length, beforeDeliveries + 2)

  assert.equal(rt.decisionCards.list({ status: 'pending' }).length, 0)
})

test('unified briefing renders Commitment Radar and Goal Drift Audit from dshMemory', async (t) => {
  const { rt } = setupPreworkHarness(t, {
    dshMemoryOverrides: {
      getMorningBriefing: () => ({
        date: '2026-12-10',
        hasContent: true,
        alreadyDelivered: false,
        sectionsMarkdown: [
          '### 昨日日报亮点\n- （暂无历史日报）',
          '### 待确认记忆缓冲区（待确认 0 条 / 已批准待落盘 0 条）\n- （当前无待处理缓冲条目）',
          '### 承诺雷达（未闭环 2 项 · 需关注 1 项）\n- [已逾期] `c1`（Alice） 周三前回复架构评审意见（我, 记录于 2026-12-07 [email#42]）',
          '### 目标偏航审计（2026-12-10 · 近 7 天）\n- **核心目标**：上线记忆与预调研闭环\n- **近期实际重心**：70% 精力在调部署脚本\n- **观察**：本周主线投入不足，存在明显偏航。\n- **建议拍板**：暂停外围折腾，先收口核心功能测试。',
        ].join('\n\n'),
        markdown: '### 今日重点',
        buffer: { pending: [], approved: [] },
        commitments: {
          totalOpen: 2,
          totalAttention: 1,
          attention: [
            {
              id: 'c1',
              summary: '周三前回复架构评审意见',
              dueDate: '2026-12-09',
              sourceDate: '2026-12-07',
              urgency: 'overdue',
              owner: '我',
              counterparty: 'Alice',
              anchor: 'email#42',
            },
          ],
          open: [
            { id: 'c2', summary: '周五前补测试', dueDate: '2026-12-11', sourceDate: '2026-12-09', urgency: 'due_soon', owner: '我' },
          ],
        },
        goalDrift: {
          auditDate: '2026-12-10',
          windowDays: 7,
          driftDetected: true,
          coreGoals: ['上线记忆与预调研闭环'],
          actualFocus: ['70% 精力在调部署脚本'],
          summary: '本周主线投入不足，存在明显偏航。',
          recommendation: '暂停外围折腾，先收口核心功能测试。',
        },
      }),
    },
  })

  const briefing = rt.ctrlBriefing.getUnifiedBriefing({ botId: 'm1', date: '2026-12-10' })
  assert.equal(briefing.hasContent, true)
  assert.match(briefing.markdown, /承诺雷达/)
  assert.match(briefing.markdown, /周三前回复架构评审意见/)
  assert.match(briefing.markdown, /目标偏航审计（2026-12-10 · 近 7 天）/)
  assert.match(briefing.markdown, /上线记忆与预调研闭环/)
  assert.match(briefing.markdown, /本周主线投入不足，存在明显偏航。/)
})
