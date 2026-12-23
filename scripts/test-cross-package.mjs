import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const harnessAnchor = pathToFileURL(resolve(ROOT, 'packages', 'dsh-ctrl', 'dev', 'harness', 'package.json')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      return nextResolve(specifier, { ...context, parentURL: harnessAnchor })
    }
    return nextResolve(specifier, context)
  },
})

const { Context } = await import('@deepseek-ai/cordis')
const { createScope } = await import('@deepseek-ai/dsh-scope')
const { ToolsService } = await import('@deepseek-ai/dsh-tools')
const NativeToolRegistryPlugin = await import('@deepseek-ai/dsh-tool-registry-native')
const dshMemoryPlugin = await import(pathToFileURL(resolve(ROOT, 'packages', 'dsh-memory', 'index.js')).href)
const dsBotPlugin = await import(pathToFileURL(resolve(ROOT, 'packages', 'dsh-ctrl', 'index.js')).href)

const memHome = mkdtempSync(join(tmpdir(), 'dsh-cross-mem-'))
const botHome = mkdtempSync(join(tmpdir(), 'dsh-cross-bot-'))

writeFileSync(join(botHome, 'state.json'), JSON.stringify({
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    p1: { id: 'p1', sessionId: 'p1', name: 'Diary', role: 'Private', private: true, instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}))

const root = new Context()
const promptSections = new Map()
let apiRoute = null

try {
  root.provide('systemPrompt', {
    section(def) {
      promptSections.set(def.name, def)
      return () => promptSections.delete(def.name)
    },
    tools() {
      return () => {}
    },
  })
  await root.plugin(ToolsService)
  await root.plugin(NativeToolRegistryPlugin)
  root.provide('llm', {
    async * stream() {},
    listProviders: () => [],
    registerAdapter: () => {
      const h = () => {}
      h.replace = () => {}
      return h
    },
  })
  root.provide('sessions', { list: () => [], get: () => undefined })
  root.provide('sessionController', { resolveAgent: async () => ({ error: { message: 'none' } }) })
  root.provide('sessionTitle', { rename: async () => {} })
  root.provide('workspaceRegistry', { resolveByPath: async () => undefined })
  root.provide('connection', {
    fetch: {
      register(opts) {
        apiRoute = opts
        return () => {}
      },
    },
  })

  const nowMs = Date.parse('2026-12-11T10:00:00+08:00')
  let memRt
  await root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    apply(ctx, cfg) {
      memRt = dshMemoryPlugin.createMemoryRuntime(ctx, cfg, {
        clock: { now: () => nowMs },
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, { home: memHome, timeZone: 'Asia/Shanghai', dayStartHour: 2 })

  let botRt
  await root.plugin({
    name: 'ds-bot',
    inject: dsBotPlugin.inject,
    apply(ctx, cfg) {
      botRt = dsBotPlugin.createRuntime(ctx, cfg)
    },
  }, { home: botHome, memory: false })

  await botRt.load()

  assert.equal(memRt.toolsApi.tools.length, 15, 'dsh-memory tool count must remain exactly 15')

  const callApi = async (endpoint, payload = {}) => {
    const res = await apiRoute.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return res.json()
  }

  let chiefAgent
  let privateAgent
  await root.plugin({
    name: 'cross-pkg-test-agents',
    inject: ['tools'],
    apply(hostCtx) {
      chiefAgent = { id: 'm1', session: { id: 'm1', surface: {}, header: {} } }
      chiefAgent.ctx = createScope(hostCtx, chiefAgent).ctx
      privateAgent = { id: 'p1', session: { id: 'p1', surface: {}, header: {} } }
      privateAgent.ctx = createScope(hostCtx, privateAgent).ctx
    },
  })

  await root.serial('agent/created', { agent: chiefAgent })
  await root.serial('agent/created', { agent: privateAgent })

  // 1. Seed journal, entity, milestone note, and regular candidate across 3-day gap + rollover alert
  await memRt.journalApi.writeJournalAtomic(
    memHome,
    '2026-12-08',
    '# 2026-12-08 日报\n\n## 做出的决定\n- [chat://2026-12-08#m1#1] 合并单仓双包 Monorepo\n',
  )
  memRt.store.insertMessage({
    scope: 'default',
    sessionId: 'm1',
    logicalDate: '2026-12-10',
    seq: 1,
    role: 'user',
    text: '昨日未登录导致日结失败的对话记录',
    timestamp: nowMs - 86_400_000,
    anchor: 'chat://2026-12-10#m1#1',
  })
  memRt.store.setRolloverState('2026-12-10', 'default', {
    status: 'failed',
    errorKind: 'recoverable',
    error: 'ACCOUNT_SIGN_IN_REQUIRED',
    updatedAt: nowMs - 3600_000,
  })
  memRt.store.insertMessage({
    scope: 'default',
    sessionId: 'm1',
    logicalDate: '2026-12-11',
    seq: 2,
    role: 'user',
    text: '记录偏好和自动里程碑验证',
    timestamp: nowMs,
    anchor: 'chat://2026-12-11#m1#1',
  })
  await memRt.service.submitBufferCandidate({
    sourceType: 'explicit',
    target: 'profile',
    section: '沟通与工作偏好',
    content: '统一用 Monorepo 根验证命令 verify',
    anchor: 'chat://2026-12-11#m1#1',
    producer: 'cross-pkg-test',
  })
  await memRt.service.submitBufferCandidate({
    sourceType: 'extracted',
    target: 'note',
    content: '[Ticket tkt-auto] should stay hidden from unified briefing & overview',
    anchor: 'chat://2026-12-11#m1#1',
    producer: 'dsh-ctrl/ticket-milestone',
  })

  // 2. panel-api delegates completely through dshMemory.getMemoryOverview / readMemoryDoc / saveMemoryDoc
  const saveRes = await callApi('ctrl-memory-save', {
    kind: 'entity',
    key: 'Monorepo',
    content: '# Monorepo\n\n- type: architecture\n- status: active\n- aliases: DualPkg\n\n## 事实记录\n- Unified packages layout verified\n',
  })
  assert.equal(saveRes.ok, true)
  assert.equal(saveRes.value.snapshotsInvalidated, true)

  const readRes = await callApi('ctrl-memory-read', { kind: 'entity', key: 'Monorepo' })
  assert.equal(readRes.ok, true)
  assert.match(readRes.value.content, /Unified packages layout verified/)

  const secretRes = await callApi('ctrl-memory-save', { kind: 'profile', content: 'token=sk-live-secret1234567890' })
  assert.equal(secretRes.ok, false)

  const journalErr = await callApi('ctrl-memory-save', { kind: 'journal', key: '2026-12-08', content: 'tamper' })
  assert.equal(journalErr.ok, false)

  const overviewRes = await callApi('ctrl-memory-overview')
  assert.equal(overviewRes.ok, true)
  assert.equal(overviewRes.value.entities.length, 1)
  assert.equal(overviewRes.value.journals.dates[0], '2026-12-08')
  assert.equal(overviewRes.value.buffer.totalPending, 1)

  // 3. ctrl_briefing consumes dshMemory sectionsMarkdown (filtering auto milestone) + preserves lazy tickets.sqlite (I2)
  const ctrlBriefing = botRt.teamTools.find(item => item.name === 'ctrl_briefing')
  const briefingOut = await ctrlBriefing.execute({ action: 'get', date: '2026-12-11' }, { agent: chiefAgent })
  assert.match(briefingOut, /最近日报亮点（2026-12-08 · 3 天前）/)
  assert.match(briefingOut, /待补跑 \/ 异常日结提醒/)
  assert.match(briefingOut, /统一用 Monorepo 根验证命令 verify/)
  assert.equal(briefingOut.includes('tkt-auto'), false)
  assert.equal(existsSync(join(botHome, 'tickets.sqlite')), false, 'zero-ticket briefing must keep tickets.sqlite uncreated')

  // 4. Context USAGE_GUIDANCE reflects tool visibility: Chief omits memory_briefing, Private keeps it (I3)
  const chiefCtx = memRt.contextApi.sectionFor('m1', { agent: chiefAgent })
  const privateCtx = memRt.contextApi.sectionFor('p1', { agent: privateAgent })
  assert.equal(chiefCtx.includes('memory_briefing'), false)
  assert.equal(privateCtx.includes('`memory_briefing`'), true)

  console.log('CROSS_PACKAGE_MONOREPO_VERIFIED_OK')
} finally {
  await root.fiber.dispose()
  rmSync(memHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  rmSync(botHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
