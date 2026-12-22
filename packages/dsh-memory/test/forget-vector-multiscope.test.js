import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as dshMemoryPlugin from '../index.js'
import { createBufferApi } from '../src/buffer.js'
import { normalizeConfig } from '../src/config.js'
import { createContextApi } from '../src/context.js'
import * as entityApi from '../src/entities.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'
import { createMemoryStore } from '../src/store.js'
import { createLocalEmbedder, createVectorApi } from '../src/vector.js'

function setupRuntimeHarness({ dir, rawConfig = {}, clock, llmImpl }) {
  const root = new Context()
  const tools = new Map()
  const emitted = []

  root.provide('llm', llmImpl ?? {
    async* stream() {
      const text = JSON.stringify({ proposals: [] })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  root.provide('tools', {
    register: (def) => {
      tools.set(def.name, def)
      return () => tools.delete(def.name)
    },
    include: (source) => {
      for (const def of source.getAll()) tools.set(def.name, def)
      return () => { for (const def of source.getAll()) tools.delete(def.name) }
    },
    get: name => tools.get(name),
  })
  root.provide('systemPrompt', { section: () => () => {} })
  root.provide('sessions', { list: () => [], get: () => undefined })
  root.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'mock', model: 'mock-flash' }) })
  root.on(dshMemoryPlugin.DAY_ROLLED_OVER_EVENT, payload => emitted.push(payload))

  let rt
  const ready = root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    Config: dshMemoryPlugin.Config,
    apply(ctx) {
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, {
        home: dir,
        timeZone: 'Asia/Shanghai',
        ...rawConfig,
      }, {
        clock,
        startTimer: false,
        autoCatchUp: false,
      })
    },
  }, {})

  return { root, tools, emitted, ready, getRuntime: () => rt }
}

async function waitUntil(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(fn(), `Timed out waiting after ${timeoutMs}ms`)
}

test('memory_forget Layer 10 guarantees zero vector/snippet residue across keyword, anchor, sessionId, and date, with 0 cost on empty index', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-forget-vec-'))
  let nowMs = Date.parse('2026-12-10T10:00:00+08:00')
  const harness = setupRuntimeHarness({
    dir,
    clock: { now: () => nowMs },
    rawConfig: {
      retrieval: { vector: { enabled: true, dimensions: 128, minScore: 0.05 } },
    },
  })
  t.after(async () => {
    const cur = harness.getRuntime()
    try { await cur?.ingestApi?.flush?.() } catch {}
    try { await cur?.bufferApi?.flush?.() } catch {}
    try { cur?.rolloverApi?.stopReadyTimer?.() } catch {}
    try { await harness.root.dispose() } catch {}
    try { cur?.store?.close?.() } catch {}
    await new Promise(resolve => setTimeout(resolve, 30))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await harness.ready
  const rt = harness.getRuntime()
  const forgetTool = harness.tools.get('memory_forget')

  // 0-cost no-op when embeddings table is empty
  rt.store.insertMessage({
    sessionId: 'sess-empty',
    logicalDate: '2026-12-08',
    seq: 1,
    role: 'user',
    text: 'Ephemeral empty index check token emptyvec991',
    timestamp: nowMs - 2 * 86_400_000,
    anchor: 'chat://2026-12-08#sess-empty#1',
  })
  assert.equal(rt.store.countEmbeddings(), 0)
  const emptyOut = await forgetTool.execute({ keyword: 'emptyvec991' }, { agent: { id: 'sess-empty' } })
  assert.match(emptyOut, /Reconciled embeddings/)
  assert.equal(rt.store.countEmbeddings(), 0)

  // Baseline keep-safe docs that must survive unrelated forgets
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-01',
    '# 2026-12-01 日报\n## 发生了什么\n- [chat://2026-12-01#keep#1] Baseline lighthouse deployment telemetry healthy.\n',
  )

  // Mode (a): keyword hidden past char 600 in a long journal + in 2nd entity fact + in 2nd lesson entry + profile
  const kwSecret = 'quantumvault7319'
  const kwQuery = `${kwSecret} meridian pulsar aurora`
  const padding = Array.from({ length: 65 }, (_, i) => `logitem${i}pad`).join(' ') // > 700 chars without repeated token inflation
  assert.ok(padding.length > 600)
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-07',
    `# 2026-12-07 日报\n## 发生了什么\n- ${padding}\n- [chat://2026-12-07#s-kw#9] Deep tail note ${kwQuery} ${kwQuery} ${kwQuery} cluster credential rotated.\n`,
  )
  await entityApi.upsertEntity(dir, {
    name: 'GatewayCluster',
    content: 'Primary node uses 8443',
    added: '2026-12-07',
    source: 'chat://2026-12-07#s-kw#1',
  })
  await entityApi.upsertEntity(dir, {
    name: 'GatewayCluster',
    content: `Secondary item ${kwQuery} note`,
    added: '2026-12-07',
    source: 'chat://2026-12-07#s-kw#2',
  })
  await lessonApi.upsertLesson(dir, {
    name: 'DeployChecks',
    content: 'Always verify health endpoint before traffic shift',
    added: '2026-12-07',
    source: 'chat://2026-12-07#s-kw#3',
  })
  await lessonApi.upsertLesson(dir, {
    name: 'DeployChecks',
    content: `Never expose ${kwQuery} debug endpoint in prod`,
    added: '2026-12-07',
    source: 'chat://2026-12-07#s-kw#4',
  })
  await profileApi.applyProfileMutation(dir, {
    op: 'add',
    section: '长期规矩与边界',
    content: `Always audit ${kwQuery} pipeline logs`,
    added: '2026-12-07',
    source: 'chat://2026-12-07#s-kw#5',
  })
  rt.store.insertMessage({
    sessionId: 's-kw',
    logicalDate: '2026-12-07',
    seq: 9,
    role: 'user',
    text: `Discussed ${kwQuery} rotation details`,
    timestamp: nowMs - 3 * 86_400_000,
    anchor: 'chat://2026-12-07#s-kw#9',
  })

  // Mode (b): anchor-only forget (without passing keyword!)
  const anchorSecret = 'cobaltmatrix4821 obsidian zeppelin'
  const targetAnchor = 'chat://2026-12-08#s-anchor#3'
  rt.store.insertMessage({
    sessionId: 's-anchor',
    logicalDate: '2026-12-08',
    seq: 3,
    role: 'user',
    text: `Anchor-only note ${anchorSecret} private roadmap`,
    timestamp: nowMs - 2 * 86_400_000,
    anchor: targetAnchor,
  })
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-08',
    `# 2026-12-08 日报\n## 发生了什么\n- [${targetAnchor}] Recorded ${anchorSecret} milestone\n`,
  )
  await entityApi.upsertEntity(dir, {
    name: 'CobaltNode',
    content: `Hosts ${anchorSecret} experimental service`,
    added: '2026-12-08',
    source: targetAnchor,
  })

  // Mode (c): sessionId-only forget (without passing keyword or date!)
  const sessSecret = 'amberfalcon6104 nebula quorum'
  const sessAnchor = 'chat://2026-12-09#s-only#2'
  rt.store.insertMessage({
    sessionId: 's-only',
    logicalDate: '2026-12-09',
    seq: 2,
    role: 'user',
    text: `Session-scoped ${sessSecret} design draft`,
    timestamp: nowMs - 86_400_000,
    anchor: sessAnchor,
  })
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-09',
    `# 2026-12-09 日报\n## 发生了什么\n- [${sessAnchor}] Discussed ${sessSecret} prototype\n`,
  )

  // Mode (d): date-only forget
  const dateSecret = 'velvetcedar9052 prism beacon'
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-06',
    `# 2026-12-06 日报\n## 发生了什么\n- [chat://2026-12-06#s-date#1] Archived ${dateSecret} trace\n`,
  )
  rt.store.insertMessage({
    sessionId: 's-date',
    logicalDate: '2026-12-06',
    seq: 1,
    role: 'user',
    text: `Whole day ${dateSecret} scratchpad`,
    timestamp: nowMs - 4 * 86_400_000,
    anchor: 'chat://2026-12-06#s-date#1',
  })

  // Sync full vector index and record which docKeys matched before forget
  rt.vectorApi.syncIndex({ force: true })
  const j07Row = rt.store.listEmbeddings().find(r => r.docKey === 'journal:2026-12-07')
  assert.ok(j07Row && !j07Row.snippet.includes(kwSecret))
  const beforeKwHits = rt.vectorApi.search({ query: kwQuery, autoSync: false, minScore: 0.12 })
  const beforeAnchorHits = rt.vectorApi.search({ query: anchorSecret, autoSync: false, minScore: 0.12 })
  const beforeSessHits = rt.vectorApi.search({ query: sessSecret, autoSync: false, minScore: 0.12 })
  const beforeDateHits = rt.vectorApi.search({ query: dateSecret, autoSync: false, minScore: 0.12 })
  assert.ok(beforeKwHits.some(h => h.docKey === 'journal:2026-12-07'))
  assert.ok(beforeKwHits.some(h => h.docKey === 'entity:gatewaycluster'))
  assert.ok(beforeKwHits.some(h => h.docKey === 'lesson:deploychecks'))
  assert.ok(beforeAnchorHits.some(h => h.docKey === 'entity:cobaltnode'))
  assert.ok(beforeAnchorHits.some(h => h.docKey === 'journal:2026-12-08'))
  assert.ok(beforeSessHits.some(h => h.docKey === 'journal:2026-12-09'))
  assert.ok(beforeDateHits.some(h => h.docKey === 'journal:2026-12-06'))

  const assertZeroResidue = (query, secretToken, targetDocKeys, label) => {
    const rows = rt.store.listEmbeddings()
    const leakedRow = rows.find(r => (
      String(r.docKey).includes(secretToken)
      || String(r.title).includes(secretToken)
      || String(r.snippet).includes(secretToken)
    ))
    assert.equal(leakedRow, undefined, `${label}: embeddings row leaked`)
    const hits = rt.vectorApi.search({ query, autoSync: false, minScore: 0.12 })
    for (const targetKey of targetDocKeys) {
      assert.equal(hits.some(h => h.docKey === targetKey), false, `${label}: target ${targetKey} still hit after forget`)
    }
    const strictHits = rt.vectorApi.search({ query, autoSync: false, minScore: 0.28 })
    assert.equal(strictHits.length, 0, `${label}: vectorApi.search still returned high-similarity hits for forgotten secret`)
  }

  // Execute all 4 forget modes
  await forgetTool.execute({ keyword: kwSecret }, { agent: { id: 's-kw' } })
  assertZeroResidue(kwQuery, kwSecret, ['journal:2026-12-07', 'entity:gatewaycluster', 'lesson:deploychecks'], 'keyword deep-tail & multi-fact')
  assert.ok(entityApi.readEntity(dir, 'GatewayCluster').facts.some(f => f.content.includes('8443')))

  await forgetTool.execute({ anchor: targetAnchor }, { agent: { id: 's-anchor' } })
  assertZeroResidue(anchorSecret, 'cobaltmatrix4821', ['entity:cobaltnode', 'journal:2026-12-08'], 'anchor-only')

  await forgetTool.execute({ sessionId: 's-only' }, { agent: { id: 'main' } })
  assertZeroResidue(sessSecret, 'amberfalcon6104', ['journal:2026-12-09'], 'sessionId-only')

  await forgetTool.execute({ date: '2026-12-06' }, { agent: { id: 'main' } })
  assertZeroResidue(dateSecret, 'velvetcedar9052', ['journal:2026-12-06'], 'date-only')

  // Unrelated journal remains indexed and searchable
  assert.equal(rt.store.listEmbeddings().some(r => r.docKey === 'journal:2026-12-01'), true)
  const baselineHits = rt.vectorApi.search({ query: 'lighthouse telemetry', autoSync: false, minScore: 0.05 })
  assert.equal(baselineHits.some(h => h.docKey === 'journal:2026-12-01'), true)
})

test('vectorApi kinds partial sync in agent/pre-step skips journals and PROFILE.md and preserves non-target embeddings', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-vec-kinds-'))
  const nowMs = Date.parse('2026-12-10T10:00:00+08:00')
  const config = normalizeConfig({
    home: dir,
    timeZone: 'Asia/Shanghai',
    retrieval: { vector: { enabled: true, dimensions: 128, minScore: 0.05 } },
  })
  const store = createMemoryStore(join(dir, 'archive.sqlite'))
  t.after(() => {
    try { store.close() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  await entityApi.upsertEntity(dir, {
    name: 'AuroraRouter',
    type: 'service',
    content: 'Canary rollout uses port 9443 with TLS health probes',
    added: '2026-12-09',
  })
  await lessonApi.upsertLesson(dir, {
    name: 'SqliteBackup',
    content: 'Always backup archive.sqlite before schema migration',
    added: '2026-12-09',
  })
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-08',
    '# 2026-12-08 日报\n## 发生了什么\n- 部署测试服务并整理归档。\n',
  )
  await profileApi.applyProfileMutation(dir, {
    op: 'add',
    section: '沟通与工作偏好',
    content: 'Prefer concise Chinese status updates',
    added: '2026-12-08',
    source: 'manual',
  })

  let listJournalCalls = 0
  let readJournalCalls = 0
  let readProfileCalls = 0
  const spyJournalApi = {
    ...journalApi,
    listJournalDates(home, opts) {
      listJournalCalls += 1
      return journalApi.listJournalDates(home, opts)
    },
    readJournal(home, date, opts) {
      readJournalCalls += 1
      return journalApi.readJournal(home, date, opts)
    },
  }
  const spyProfileApi = {
    ...profileApi,
    readProfile(home) {
      readProfileCalls += 1
      return profileApi.readProfile(home)
    },
  }

  let embedCalls = 0
  const baseEmb = createLocalEmbedder({ dimensions: 128 })
  const spyEmbedder = {
    dimensions: 128,
    embed(text) {
      embedCalls += 1
      return baseEmb.embed(text)
    },
  }

  const vectorApi = createVectorApi({
    config,
    store,
    journalApi: spyJournalApi,
    entityApi,
    lessonApi,
    profileApi: spyProfileApi,
    embedder: spyEmbedder,
    clock: { now: () => nowMs },
  })
  const bufferApi = createBufferApi({ home: dir, config, store, profileApi, lessonApi, clock: { now: () => nowMs } })
  const contextApi = createContextApi({
    config,
    store,
    profileApi: spyProfileApi,
    journalApi: spyJournalApi,
    bufferApi,
    entityApi,
    lessonApi,
    vectorApi,
    clock: { now: () => nowMs },
  })

  // 1. Partial vector search for ['entity', 'lesson'] touches 0 journals and 0 PROFILE.md
  const partialHits = vectorApi.search({
    query: 'canary tls health probe',
    kinds: ['entity', 'lesson'],
    limit: 4,
    minScore: 0.05,
  })
  assert.ok(partialHits.some(h => h.docKey === 'entity:aurorarouter'))
  assert.equal(listJournalCalls, 0)
  assert.equal(readJournalCalls, 0)
  assert.equal(readProfileCalls, 0)
  assert.equal(embedCalls, 3) // 1 entity + 1 lesson + 1 query

  // 2. agent/pre-step buildDeltaForSession with retrieval.vector.enabled touches 0 journals/profile
  store.upsertSessionState('prestep-s1', { scope: 'default', memoryMode: 'full', sceneMode: 'work' })
  embedCalls = 0
  const delta = contextApi.buildDeltaForSession('prestep-s1', 'default', 0, 'canary tls health', { isInteractiveTurn: true })
  const deltaText = delta?.content?.[0]?.text ?? ''
  assert.ok(deltaText.includes('AuroraRouter'))
  assert.equal(listJournalCalls, 0)
  assert.equal(readJournalCalls, 0)
  assert.equal(readProfileCalls, 0)
  assert.equal(embedCalls, 1) // clean partial corpus -> query only!

  // 3. Full sync indexes journal + profile; subsequent partial sync preserves them and ignores journal churn
  const fullSync = vectorApi.syncIndex({ force: true })
  assert.equal(fullSync.total, 4)
  assert.equal(store.listEmbeddings().some(r => r.kind === 'journal'), true)
  assert.equal(store.listEmbeddings().some(r => r.kind === 'profile'), true)

  listJournalCalls = 0
  readJournalCalls = 0
  readProfileCalls = 0
  embedCalls = 0
  // Establish warm partial baseline after fullSync, then add a journal: partial cache must remain hot (skipped=true)
  const resyncPartial = vectorApi.syncIndex({ kinds: ['entity', 'lesson'] })
  assert.equal(resyncPartial.updated, 0)
  assert.equal(resyncPartial.removed, 0)
  await journalApi.writeJournalAtomic(
    dir,
    '2026-12-09',
    '# 2026-12-09 日报\n## 发生了什么\n- 新增一条完全不相关的日报测试。\n',
  )
  const warmPartial = vectorApi.syncIndex({ kinds: ['entity', 'lesson'] })
  assert.equal(warmPartial.skipped, true)
  assert.equal(listJournalCalls, 0)
  assert.equal(readJournalCalls, 0)
  assert.equal(readProfileCalls, 0)
  assert.equal(embedCalls, 0)

  // Forced partial sync must NOT prune existing journal or profile rows
  const forcedPartial = vectorApi.syncIndex({ kinds: ['entity', 'lesson'], force: true })
  assert.equal(forcedPartial.total, 2)
  assert.equal(forcedPartial.removed, 0)
  assert.equal(store.listEmbeddings().some(r => r.kind === 'journal'), true)
  assert.equal(store.listEmbeddings().some(r => r.kind === 'profile'), true)
  assert.equal(listJournalCalls, 0)
  assert.equal(readJournalCalls, 0)
  assert.equal(readProfileCalls, 0)
})

test('multi-scope includeScopes isolates journals, rollover, Dream, notifyModelReady, vector, briefing, and context', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-multiscope-'))
  let nowMs = Date.parse('2026-12-10T09:00:00+08:00')
  let authBlocked = false

  const harness = setupRuntimeHarness({
    dir,
    clock: { now: () => nowMs },
    rawConfig: {
      ingest: { includeScopes: ['default', 'work'] },
      idleMinutes: 30,
      dream: {
        enabled: true,
        useLlm: true,
        minNewJournals: 1,
        intervalDays: 1,
        autoCommitCards: false,
      },
      retrieval: { vector: { enabled: true, dimensions: 128, minScore: 0.05 } },
    },
    llmImpl: {
      async* stream(request) {
        if (authBlocked) {
          throw Object.assign(new Error('Sign in required'), { code: 'ACCOUNT_SIGN_IN_REQUIRED' })
        }
        const sys = String(request.system ?? '')
        const promptText = String(request.messages?.[0]?.content?.[0]?.text ?? '')
        let out = '{}'
        if (sys.includes('Dream Consolidator')) {
          const isWork = promptText.includes('WorkOnlyAnchorMarker')
          out = JSON.stringify({
            proposals: [
              {
                target: 'profile',
                op: 'add',
                section: '沟通与工作偏好',
                content: isWork ? 'Work scope nightly cadence enabled' : 'Default scope daily cadence enabled',
                reason: 'multiscope dream consolidation',
              },
            ],
          })
        } else if (sys.includes('记忆索引')) {
          out = '===L0_ABSTRACT===\n2026-12 测试归档。\n===L1_OVERVIEW===\n# 2026-12 月度概览\n\n## 核心事件索引\n- 归档测试'
        } else {
          const dateMatch = /目标逻辑日期：(\d{4}-\d{2}-\d{2})/.exec(promptText)
          const date = dateMatch?.[1] ?? '2026-12-09'
          const anchorMatch = /(chat:\/\/[^\s\]]+)/.exec(promptText)
          const anchor = anchorMatch?.[1] ?? `chat://${date}#s#1`
          const marker = promptText.includes('WorkOnlyAnchorMarker')
            ? 'WorkOnlyAnchorMarker 工作区发布检查'
            : 'DefaultOnlyAnchorMarker 默认空间日常总结'
          out = `# ${date} 日报\n## 发生了什么\n- [${anchor}] ${marker}\n## 做出的决定\n- （无）\n## 新建/变更的事项\n- （无）\n## 纠正与教训\n- （无）\n## 悬而未决的问题\n- （无）\n## 提到的实体\n- （无）`
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: out }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: out } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  t.after(async () => {
    const cur = harness.getRuntime()
    try { await cur?.ingestApi?.flush?.() } catch {}
    try { await cur?.bufferApi?.flush?.() } catch {}
    try { cur?.rolloverApi?.stopReadyTimer?.() } catch {}
    try { await harness.root.dispose() } catch {}
    try { cur?.store?.close?.() } catch {}
    await new Promise(resolve => setTimeout(resolve, 30))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  await harness.ready
  const rt = harness.getRuntime()

  // Seed messages and pending buffer items for 2026-12-09 in both 'default' and 'work'
  const day09Ms = Date.parse('2026-12-09T14:00:00+08:00')
  rt.store.upsertSessionState('sess-default', { scope: 'default', memoryMode: 'full' })
  rt.store.upsertSessionState('sess-work', { scope: 'work', memoryMode: 'full' })
  rt.store.insertMessage({
    scope: 'default',
    sessionId: 'sess-default',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: 'DefaultOnlyAnchorMarker default scope message',
    timestamp: day09Ms,
    anchor: 'chat://2026-12-09#sess-default#1',
  })
  rt.store.insertMessage({
    scope: 'work',
    sessionId: 'sess-work',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: 'WorkOnlyAnchorMarker work scope message',
    timestamp: day09Ms,
    anchor: 'chat://2026-12-09#sess-work#1',
  })
  const defBuf = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-09',
    scope: 'default',
    content: 'Default scope approved fact',
    anchor: 'chat://2026-12-09#sess-default#1',
  })
  await rt.bufferApi.appendStatus({ id: defBuf.id, logicalDate: '2026-12-09', status: 'approved', by: 'user' })
  const workBuf = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-09',
    scope: 'work',
    content: 'Work scope approved fact',
    anchor: 'chat://2026-12-09#sess-work#1',
  })
  await rt.bufferApi.appendStatus({ id: workBuf.id, logicalDate: '2026-12-09', status: 'approved', by: 'user' })

  // Startup catch-up without explicit scope iterates ['default', 'work']
  const rolloverRes = await rt.rolloverApi.checkAndRollover({ isStartup: true })
  assert.equal(rolloverRes.rolledOver.length, 2)
  assert.ok(rolloverRes.byScope?.default && rolloverRes.byScope?.work)
  assert.equal(harness.emitted.length, 2)
  assert.deepEqual(harness.emitted.map(e => e.scope).sort(), ['default', 'work'])

  const defaultJournal = journalApi.readJournal(dir, '2026-12-09', { scope: 'default' })
  const workJournal = journalApi.readJournal(dir, '2026-12-09', { scope: 'work' })
  assert.match(defaultJournal, /DefaultOnlyAnchorMarker/)
  assert.doesNotMatch(defaultJournal, /WorkOnlyAnchorMarker/)
  assert.match(workJournal, /WorkOnlyAnchorMarker/)
  assert.doesNotMatch(workJournal, /DefaultOnlyAnchorMarker/)
  assert.ok(journalApi.journalPath(dir, '2026-12-09', { scope: 'work' }).includes('scopes'))
  assert.equal(rt.store.getRolloverState('2026-12-09', 'default')?.status, 'done')
  assert.equal(rt.store.getRolloverState('2026-12-09', 'work')?.status, 'done')

  // Independent Dream watermarks
  assert.ok(rt.dreamApi.getWatermark('default')?.lastProcessedJournalDate === '2026-12-09')
  assert.ok(rt.dreamApi.getWatermark('work')?.lastProcessedJournalDate === '2026-12-09')
  assert.match(profileApi.readProfile(dir), /Default scope approved fact/)
  assert.match(profileApi.readProfile(dir), /Work scope approved fact/)

  // Scoped vector sync/search without doc_key PK collision
  const vecDef = rt.vectorApi.search({ query: 'DefaultOnlyAnchorMarker 默认空间日常总结', scope: 'default', minScore: 0.12 })
  const vecWork = rt.vectorApi.search({ query: 'WorkOnlyAnchorMarker 工作区发布检查', scope: 'work', minScore: 0.12 })
  assert.equal(vecDef.some(h => h.docKey === 'journal:2026-12-09'), true)
  assert.equal(vecWork.some(h => h.docKey === 'journal:work:2026-12-09'), true)
  assert.equal(rt.store.listEmbeddings().filter(r => r.kind === 'journal').length, 2)

  // Scoped tools, briefing, service, and context section isolation
  const readWorkJournal = await harness.tools.get('memory_journal_read').execute({ date: '2026-12-09' }, { agent: { id: 'sess-work' } })
  assert.match(readWorkJournal, /WorkOnlyAnchorMarker/)
  const searchWork = await harness.tools.get('memory_search').execute({ query: 'WorkOnlyAnchorMarker' }, { agent: { id: 'sess-work' } })
  assert.match(searchWork, /WorkOnlyAnchorMarker/)

  const workBriefing = rt.briefingApi.getMorningBriefing({ date: '2026-12-10', scope: 'work' })
  assert.match(workBriefing.yesterday.path, /scopes/)
  const workCtx = rt.contextApi.sectionFor('sess-work')
  assert.match(workCtx, /WorkOnlyAnchorMarker/)
  assert.doesNotMatch(workCtx, /DefaultOnlyAnchorMarker/)

  const overviewWork = rt.service.getMemoryOverview({ scope: 'work' })
  assert.match(overviewWork.journals.latestContent, /WorkOnlyAnchorMarker/)
  assert.match(rt.service.readMemoryDoc({ kind: 'journal', key: '2026-12-09', scope: 'work' }).content, /WorkOnlyAnchorMarker/)

  // Scoped memory_forget in 'work' does not delete 'default' journal
  await harness.tools.get('memory_forget').execute({ date: '2026-12-09' }, { agent: { id: 'sess-work' } })
  assert.doesNotMatch(journalApi.readJournal(dir, '2026-12-09', { scope: 'work' }), /WorkOnlyAnchorMarker/)
  assert.match(journalApi.readJournal(dir, '2026-12-09', { scope: 'default' }), /DefaultOnlyAnchorMarker/)

  // Advance to 2026-12-11, simulate startup auth failure on 2026-12-10 in both scopes, then wake both via single assistant reply
  const day10Ms = Date.parse('2026-12-10T15:00:00+08:00')
  nowMs = Date.parse('2026-12-11T09:00:00+08:00')
  rt.store.insertMessage({
    scope: 'default',
    sessionId: 'sess-default',
    logicalDate: '2026-12-10',
    seq: 2,
    role: 'user',
    text: 'DefaultOnlyAnchorMarker day10 task',
    timestamp: day10Ms,
    anchor: 'chat://2026-12-10#sess-default#2',
  })
  rt.store.insertMessage({
    scope: 'work',
    sessionId: 'sess-work',
    logicalDate: '2026-12-10',
    seq: 2,
    role: 'user',
    text: 'WorkOnlyAnchorMarker day10 task',
    timestamp: day10Ms,
    anchor: 'chat://2026-12-10#sess-work#2',
  })

  authBlocked = true
  const failRes = await rt.rolloverApi.checkAndRollover({ isStartup: true })
  assert.equal(failRes.failed.length, 2)
  assert.equal(rt.store.getRolloverState('2026-12-10', 'default')?.error_kind, 'recoverable')
  assert.equal(rt.store.getRolloverState('2026-12-10', 'work')?.error_kind, 'recoverable')

  authBlocked = false
  rt.rolloverApi.stopReadyTimer()
  // Recreate with short readyDelay via handleSessionEvent simulation: directly call notifyModelReady through ingest
  // Note: default readyCatchupDelayMs is 3000ms, well within 5000ms waitUntil
  const handled = rt.ingestApi.handleSessionEvent(
    { id: 'sess-default', header: { id: 'sess-default', origin: 'main' }, inheritedEventCount: 0 },
    {
      type: 'assistant/message',
      seq: 3,
      time: nowMs,
      surfaceOp: 'append',
      data: { message: { content: [{ type: 'text', text: 'Ready now.' }] } },
    },
  )
  assert.equal(handled, true)
  await waitUntil(
    () => (
      rt.store.getRolloverState('2026-12-10', 'default')?.status === 'done'
      && rt.store.getRolloverState('2026-12-10', 'work')?.status === 'done'
    ),
    8000,
  )
  assert.match(journalApi.readJournal(dir, '2026-12-10', { scope: 'default' }), /DefaultOnlyAnchorMarker/)
  assert.match(journalApi.readJournal(dir, '2026-12-10', { scope: 'work' }), /WorkOnlyAnchorMarker/)
})
