import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import * as dshMemoryPlugin from '../index.js'
import { Config, normalizeConfig, snapshotLiveConfig } from '../src/config.js'
import { callLlmOneShot, resolveLlmCallOptions } from '../src/digest.js'
import * as entityApi from '../src/entities.js'
import * as journalApi from '../src/journal.js'
import * as lessonApi from '../src/lessons.js'
import * as profileApi from '../src/profile.js'

function setupRuntime(t, { rawConfig = {}, defaultSelection, llmImpl, startNow } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-a3-'))
  let nowMs = startNow ?? Date.parse('2026-12-10T10:00:00+08:00')
  const clock = { now: () => nowMs }
  const root = new Context()
  const tools = new Map()
  const llmRequests = []

  root.provide('llm', llmImpl ?? {
    async* stream(req) {
      llmRequests.push(req)
      const text = JSON.stringify({ proposals: [] })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 100, outputTokens: 40, reasoningTokens: 12 } }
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
  root.provide('agentDefaultModel', {
    currentSelection: () => defaultSelection ?? { provider: 'mock', model: 'mock-reasoner', reasoningEffort: 'high' },
  })

  let rt
  const ready = root.plugin({
    name: 'dsh-memory',
    inject: dshMemoryPlugin.inject,
    Config,
    apply(ctx) {
      rt = dshMemoryPlugin.createMemoryRuntime(ctx, rawConfig instanceof Object && 'home' in rawConfig ? rawConfig : {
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

  t.after(async () => {
    try { await rt?.ingestApi?.flush?.() } catch {}
    try { await rt?.bufferApi?.flush?.() } catch {}
    try { rt?.rolloverApi?.stopReadyTimer?.() } catch {}
    try { await root.dispose() } catch {}
    try { rt?.store?.close?.() } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  return {
    dir,
    clock,
    setNow: (ms) => { nowMs = ms },
    ready,
    tools,
    llmRequests,
    getRuntime: () => rt,
    runTool: (name, args, sessionId = 'main') => tools.get(name).execute(args, { agent: { id: sessionId }, signal: new AbortController().signal }),
  }
}

test('Dream and Micro-Dream record batch_audit entries and memory_rollback atomically unwinds them while preserving tools.length === 15', async (t) => {
  const env = setupRuntime(t, {
    rawConfig: {
      dream: { useLlm: true, intervalDays: 1, minNewJournals: 1, autoCommitCards: true, micro: { enabled: true } },
    },
    llmImpl: {
      async* stream(req) {
        env.llmRequests.push(req)
        const isMicro = req.system.includes('Micro-Dream')
        const payload = isMicro
          ? {
            proposals: [
              {
                kind: 'dream',
                target: 'entity:ApolloMicro',
                op: 'add',
                content: 'Micro-Dream auto-committed entity fact',
                aliases: ['ApolloM'],
                reason: 'micro entity',
                evidenceAnchor: 'chat://2026-12-10#main#2',
              },
            ],
            commitments: [],
          }
          : {
            proposals: [
              {
                target: 'profile',
                op: 'add',
                section: '沟通与工作偏好',
                content: 'Dream 拟定待审画像提案',
                reason: 'profile proposal',
              },
              {
                target: 'entity:NewDreamNode',
                op: 'add',
                content: '全新实体首条记录',
                reason: 'new entity card',
                evidenceAnchor: 'chat://2026-12-09#main#1',
              },
              {
                target: 'entity:ExistingNode',
                op: 'add',
                content: '追加到既有实体卡的事实',
                reason: 'existing entity append',
                evidenceAnchor: 'chat://2026-12-09#main#1',
              },
              {
                target: 'lesson:NewDreamLesson',
                op: 'add',
                tags: ['deploy'],
                triggers: ['nginx'],
                content: '先校验配置再重启服务',
                reason: 'new lesson card',
                evidenceAnchor: 'chat://2026-12-09#main#1',
              },
            ],
            commitments: [
              { op: 'open', owner: 'user', summary: '周五前评审发布清单', dueDate: '2026-12-12', evidenceAnchor: 'chat://2026-12-09#main#1' },
              { op: 'close', id: null },
            ],
          }
        const text = JSON.stringify(payload)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 120, outputTokens: 55, reasoningTokens: 18 } }
      },
    },
  })

  await env.ready
  const rt = env.getRuntime()
  assert.equal(rt.toolsApi.tools.length, 15)

  await entityApi.upsertEntity(env.dir, {
    name: 'ExistingNode',
    content: '既有保留事实',
    added: '2026-12-01',
    source: 'manual',
  })
  const openBefore = rt.commitmentsApi.upsertCommitment({
    scope: 'default',
    owner: 'user',
    summary: '旧承诺待闭环',
    sourceDate: '2026-12-08',
  })
  assert.equal(openBefore.ok, true)

  rt.store.insertMessage({
    sessionId: 'main',
    logicalDate: '2026-12-09',
    seq: 1,
    role: 'user',
    text: '讨论 NewDreamNode、ExistingNode 与发布清单。',
    timestamp: Date.parse('2026-12-09T11:00:00+08:00'),
    anchor: 'chat://2026-12-09#main#1',
  })
  await journalApi.writeJournalAtomic(env.dir, '2026-12-09', '# 2026-12-09 日报\n## 发生了什么\n- [chat://2026-12-09#main#1] 讨论服务节点。\n')

  const dreamRes = await rt.dreamApi.runDream({ scope: 'default', force: true })
  assert.equal(dreamRes.ok, true)
  assert.ok(dreamRes.batchId?.startsWith('dream-'))
  assert.deepEqual(dreamRes.llmUsage, { inputTokens: 120, outputTokens: 55, reasoningTokens: 18, totalTokens: 175 })
  assert.ok(existsSync(entityApi.entityPath(env.dir, entityApi.entitySlug('NewDreamNode'))))
  assert.ok(existsSync(lessonApi.lessonPath(env.dir, lessonApi.lessonSlug('NewDreamLesson'))))
  assert.equal(entityApi.readEntity(env.dir, 'ExistingNode').facts.length, 2)
  assert.equal(rt.bufferApi.listItems({ statuses: ['pending'] }).length, 1)
  assert.equal(rt.commitmentsApi.listCommitments({ scope: 'default', statuses: ['open'] }).length, 2)

  // List batches via memory_rollback(action="list")
  const listOut = await env.runTool('memory_rollback', { action: 'list' })
  assert.match(listOut, new RegExp(dreamRes.batchId))

  // Atomic rollback via memory_rollback(batchId=...)
  const undoOut = await env.runTool('memory_rollback', { batchId: dreamRes.batchId })
  assert.match(undoOut, /Rolled back batch/)
  assert.match(undoOut, /restored 5 item\(s\)/)

  // Newly created card files deleted; pre-existing card keeps original fact only; pending proposal rejected; opened commitment dismissed
  assert.equal(existsSync(entityApi.entityPath(env.dir, entityApi.entitySlug('NewDreamNode'))), false)
  assert.equal(existsSync(lessonApi.lessonPath(env.dir, lessonApi.lessonSlug('NewDreamLesson'))), false)
  const existingAfter = entityApi.readEntity(env.dir, 'ExistingNode')
  assert.equal(existingAfter.facts.length, 1)
  assert.equal(existingAfter.facts[0].content, '既有保留事实')
  assert.equal(rt.bufferApi.listItems({ statuses: ['pending'] }).length, 0)
  assert.equal(rt.commitmentsApi.listCommitments({ scope: 'default', statuses: ['open'] }).length, 1)

  // Idempotent on repeat
  const repeatOut = await env.runTool('memory_rollback', { batchId: dreamRes.batchId })
  assert.match(repeatOut, /already rolled back earlier/)

  // Micro-Dream batch undo
  rt.store.insertMessage({
    sessionId: 'main',
    logicalDate: '2026-12-10',
    seq: 2,
    role: 'user',
    text: '盘中记录 ApolloMicro 信息。',
    timestamp: Date.parse('2026-12-10T11:00:00+08:00'),
    anchor: 'chat://2026-12-10#main#2',
  })
  const microRes = await rt.dreamApi.runMicroDream({ scope: 'default' })
  assert.equal(microRes.ok, true, JSON.stringify(microRes))
  assert.ok(microRes.batchId?.startsWith('micro-'), JSON.stringify(microRes))
  assert.ok(entityApi.readEntity(env.dir, 'ApolloMicro'))

  const microUndo = await rt.batchUndoApi.rollbackBatch(microRes.batchId)
  assert.equal(microUndo.ok, true)
  assert.equal(microUndo.restoredCount, 1)
  assert.equal(entityApi.readEntity(env.dir, 'ApolloMicro'), undefined)
})

test('settle-* batch undo restores add/replace/retire on PROFILE, entities, and lessons while skipping externally modified conflicts', async (t) => {
  const env = setupRuntime(t)
  await env.ready
  const rt = env.getRuntime()

  // Seed baseline profile, entity, lesson
  const p1 = await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '沟通与工作偏好',
    content: '旧画像规则：用 npm',
    added: '2026-12-01',
    source: 'manual',
  })
  const p2 = await profileApi.applyProfileMutation(env.dir, {
    op: 'add',
    section: '沟通与工作偏好',
    content: '待淘汰旧规则',
    added: '2026-12-01',
    source: 'manual',
  })
  const entBase = await entityApi.upsertEntity(env.dir, {
    name: 'Gateway',
    content: '监听 8080 端口',
    added: '2026-12-01',
    source: 'manual',
  })
  const lesBase = await lessonApi.upsertLesson(env.dir, {
    name: 'ReleaseFlow',
    content: '发版前跑单测',
    added: '2026-12-01',
    source: 'manual',
  })

  rt.store.insertMessage({
    sessionId: 'main',
    logicalDate: '2026-12-10',
    seq: 1,
    role: 'user',
    text: '改用 pnpm，淘汰旧规则，Gateway 改 9090，补新教训',
    timestamp: Date.parse('2026-12-10T09:00:00+08:00'),
    anchor: 'chat://2026-12-10#main#1',
  })

  const bAdd = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-10',
    sourceType: 'explicit',
    target: 'profile',
    op: 'add',
    section: '沟通与工作偏好',
    content: '新增偏好：回答精简',
    anchor: 'chat://2026-12-10#main#1',
  })
  const bReplace = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-10',
    sourceType: 'explicit',
    target: 'profile',
    op: 'replace',
    section: '沟通与工作偏好',
    content: '新画像规则：用 pnpm',
    supersedesId: p1.id,
    anchor: 'chat://2026-12-10#main#1',
  })
  const bRetire = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-10',
    sourceType: 'explicit',
    target: 'profile',
    op: 'retire',
    section: '沟通与工作偏好',
    content: '淘汰旧规则',
    supersedesId: p2.id,
    anchor: 'chat://2026-12-10#main#1',
  })
  const bEntReplace = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-10',
    sourceType: 'explicit',
    target: 'entity:Gateway',
    op: 'replace',
    content: '监听 9090 端口',
    supersedesId: entBase.factId,
    anchor: 'chat://2026-12-10#main#1',
  })
  const bLesAdd = await rt.bufferApi.appendCreate({
    logicalDate: '2026-12-10',
    sourceType: 'explicit',
    target: 'lesson:ReleaseFlow',
    op: 'add',
    content: '发版前务必检查 bundle',
    anchor: 'chat://2026-12-10#main#1',
  })

  const confirmRes = await rt.briefingApi.confirmItems({
    approveIds: [bAdd.id, bReplace.id, bRetire.id, bEntReplace.id, bLesAdd.id],
    settleNow: true,
    scope: 'default',
  })
  const settleBatchId = confirmRes.settlement?.batchId
  assert.ok(settleBatchId?.startsWith('settle-'))

  // Verify post-settle state
  const settledEntries = profileApi.parseProfileEntries(profileApi.readProfile(env.dir))
  const addedEntry = settledEntries.find(e => e.content === '新增偏好：回答精简')
  assert.ok(addedEntry)
  assert.ok(settledEntries.some(e => e.content === '新画像规则：用 pnpm'))
  assert.equal(settledEntries.some(e => e.id === p2.id), false)
  assert.equal(entityApi.readEntity(env.dir, 'Gateway').facts[0].content, '监听 9090 端口')
  assert.equal(lessonApi.readLesson(env.dir, 'ReleaseFlow').entries.length, 2)

  // Externally edit the added profile entry -> rollback should skip it as a conflict while restoring all other items!
  await profileApi.applyProfileMutation(env.dir, {
    op: 'replace',
    targetId: addedEntry.id,
    content: '用户手工二次修改后的偏好',
    added: '2026-12-10',
    source: 'manual',
  })
  // Note: replace creates a new id; let's also test hash mismatch in place by modifying via another batch or check conflict on replace:
  // Actually `replace` changed `addedEntry.id` to a new id so `addedEntry.id` is absent (`op === 'add'` treats absent as already gone);
  // let's directly mutate the content of `ReleaseFlow`'s newly added lesson entry in place to trigger exact hash-mismatch conflict!
  const lesCard = lessonApi.readLesson(env.dir, 'ReleaseFlow')
  const lesPath = lessonApi.lessonPath(env.dir, 'ReleaseFlow')
  writeFileSync(lesPath, readFileSync(lesPath, 'utf8').replace('发版前务必检查 bundle', '人工改写后的教训内容'), 'utf8')
  lessonApi.invalidateLessonCache(env.dir, lesCard.slug)

  const undoRes = await rt.batchUndoApi.rollbackBatch(settleBatchId)
  assert.equal(undoRes.ok, true)
  assert.equal(undoRes.skippedConflicts.length, 1)
  assert.equal(undoRes.skippedConflicts[0].reason, 'MODIFIED_EXTERNALLY')
  assert.match(undoRes.skippedConflicts[0].target, /les_02/)

  // Profile replaced & retired items restored cleanly, entity restored to 8080, manually edited lesson preserved!
  const restoredProfile = profileApi.parseProfileEntries(profileApi.readProfile(env.dir))
  assert.ok(restoredProfile.some(e => e.id === p1.id && e.content === '旧画像规则：用 npm'))
  assert.ok(restoredProfile.some(e => e.id === p2.id && e.content === '待淘汰旧规则'))
  assert.equal(entityApi.readEntity(env.dir, 'Gateway').facts[0].content, '监听 8080 端口')
  assert.ok(lessonApi.readLesson(env.dir, 'ReleaseFlow').entries.some(e => e.content === '人工改写后的教训内容'))
})

test('memory_forget Layer 11 purges batch_audit entries across keyword, anchor, and date with zero residue', async (t) => {
  const kwSecret = 'amberorchid9182'
  const anchorSecret = 'velvetquartz4410'
  const env = setupRuntime(t, {
    rawConfig: {
      dream: { useLlm: true, intervalDays: 1, minNewJournals: 1, autoCommitCards: true },
    },
    llmImpl: {
      async* stream() {
        const text = JSON.stringify({
          proposals: [
            {
              target: 'entity:SecretVault',
              op: 'add',
              content: `Contains ${kwSecret} secret detail`,
              reason: 'kw canary',
              evidenceAnchor: 'chat://2026-12-09#main#1',
            },
            {
              target: 'entity:AnchorNode',
              op: 'add',
              content: `Linked to ${anchorSecret}`,
              reason: 'anchor canary',
              evidenceAnchor: 'chat://2026-12-09#main#2',
            },
            {
              target: 'entity:KeepSafeNode',
              op: 'add',
              content: 'Healthy baseline server note',
              reason: 'baseline keep',
              evidenceAnchor: 'chat://2026-12-09#main#3',
            },
          ],
          commitments: [],
        })
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })

  await env.ready
  const rt = env.getRuntime()

  rt.store.insertMessage({ sessionId: 'main', logicalDate: '2026-12-09', seq: 1, role: 'user', text: `Note ${kwSecret}`, timestamp: 1, anchor: 'chat://2026-12-09#main#1' })
  rt.store.insertMessage({ sessionId: 'main', logicalDate: '2026-12-09', seq: 2, role: 'user', text: `Note ${anchorSecret}`, timestamp: 2, anchor: 'chat://2026-12-09#main#2' })
  rt.store.insertMessage({ sessionId: 'main', logicalDate: '2026-12-09', seq: 3, role: 'user', text: 'KeepSafeNode healthy', timestamp: 3, anchor: 'chat://2026-12-09#main#3' })
  await journalApi.writeJournalAtomic(env.dir, '2026-12-09', '# 2026-12-09 日报\n## 发生了什么\n- [chat://2026-12-09#main#1] 测试\n')

  const dreamRes = await rt.dreamApi.runDream({ scope: 'default', force: true })
  assert.equal(dreamRes.ok, true)
  assert.equal(rt.store.getBatchAudit(dreamRes.batchId).operations.length, 3)

  // Forget by keyword -> removes only SecretVault op
  const forgetKw = await env.runTool('memory_forget', { keyword: kwSecret })
  assert.match(forgetKw, /Purged 0 batch audit\(s\) \(1 op\(s\)\)/)
  const afterKw = rt.store.getBatchAudit(dreamRes.batchId)
  assert.equal(afterKw.operations.length, 2)
  assert.equal(JSON.stringify(afterKw).includes(kwSecret), false)

  // Forget by anchor -> removes only AnchorNode op, KeepSafeNode survives
  await env.runTool('memory_forget', { anchor: 'chat://2026-12-09#main#2' })
  const afterAnchor = rt.store.getBatchAudit(dreamRes.batchId)
  assert.equal(afterAnchor.operations.length, 1)
  assert.equal(afterAnchor.operations[0].name, 'KeepSafeNode')

  // Forget by date -> deletes batch row matching logicalDate=2026-12-10
  await env.runTool('memory_forget', { date: '2026-12-10' })
  assert.equal(rt.store.getBatchAudit(dreamRes.batchId), undefined)
  assert.equal(rt.store.listBatchAudits().length, 0)
})

test('reasoning token budget defaults, live config hot-reload, graceful unsupported-param downgrade, and usage observability', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-budget-'))
  const rawSchemaConfig = Config({
    home: dir,
    timeZone: 'Asia/Shanghai',
    dream: { useLlm: true, intervalDays: 1, minNewJournals: 1 },
  })
  const normalizedDefault = normalizeConfig(rawSchemaConfig)
  assert.equal(normalizedDefault.digest.reasoningEffort, 'low')
  assert.equal(normalizedDefault.digest.maxOutputTokens, 8192)
  assert.equal(normalizedDefault.digest.reasoningBudgetTokens, 0)
  assert.equal(normalizedDefault.dream.reasoningEffort, 'low')
  assert.equal(normalizedDefault.dream.maxOutputTokens, 4096)
  assert.equal(normalizedDefault.dream.micro.maxOutputTokens, 2048)

  // Snapshot preserves exact { provider, model } shapes on *.llm
  const snap = snapshotLiveConfig(normalizedDefault)
  assert.deepEqual(snap.digest.llm, { provider: null, model: null })
  assert.deepEqual(snap.dream.llm, { provider: null, model: null })
  assert.equal(snap.digest.reasoningEffort, 'low')
  assert.equal(snap.dream.maxOutputTokens, 4096)

  const defaultCtx = {
    get: name => (name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'p1', model: 'm1', reasoningEffort: 'high' }) }
      : undefined),
  }
  assert.deepEqual(resolveLlmCallOptions(defaultCtx, normalizedDefault, 'digest'), {
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'low',
    maxTokens: 8192,
  })
  assert.deepEqual(resolveLlmCallOptions(defaultCtx, normalizedDefault, 'dream', { isMicro: true }), {
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'low',
    maxTokens: 2048,
  })

  // Live volatile update to inherit + budgetTokens
  updateVolatile(rawSchemaConfig.digest.reasoningEffort, createVolatile('inherit'))
  updateVolatile(rawSchemaConfig.digest.reasoningBudgetTokens, createVolatile(1024))
  updateVolatile(rawSchemaConfig.dream.reasoningEffort, createVolatile('none'))
  assert.deepEqual(resolveLlmCallOptions(defaultCtx, normalizedDefault, 'digest'), {
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'high',
    maxTokens: 8192,
    reasoningBudgetTokens: 1024,
  })
  assert.deepEqual(resolveLlmCallOptions(defaultCtx, normalizedDefault, 'dream'), {
    provider: 'p1',
    model: 'm1',
    maxTokens: 4096,
  })

  // Graceful degradation when provider rejects reasoningBudgetTokens and then reasoningEffort
  const seenRequests = []
  const warnings = []
  const flakyCtx = {
    llm: {
      async* stream(req) {
        seenRequests.push({ ...req })
        if (req.reasoningBudgetTokens) {
          throw new Error('HTTP 400: unknown parameter reasoningBudgetTokens')
        }
        if (req.reasoningEffort) {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'invalid_request', message: 'unsupported reasoningEffort parameter' } } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '{"proposals":[]}' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"proposals":[]}' } }
        yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 80, outputTokens: 20, reasoningTokens: 0 } }
      },
    },
  }
  let capturedUsage = null
  const outText = await callLlmOneShot(flakyCtx, {
    provider: 'p1',
    model: 'm1',
    reasoningEffort: 'low',
    reasoningBudgetTokens: 1024,
    maxTokens: 4096,
    system: 'sys',
    prompt: 'usr',
    retryDelayMs: 1,
    onUsage: (u) => { capturedUsage = u },
    warn: (...args) => warnings.push(args),
  })
  assert.equal(outText, '{"proposals":[]}')
  assert.equal(seenRequests.length, 3)
  assert.equal(seenRequests[0].reasoningBudgetTokens, 1024)
  assert.equal(seenRequests[1].reasoningBudgetTokens, undefined)
  assert.equal(seenRequests[1].reasoningEffort, 'low')
  assert.equal(seenRequests[2].reasoningEffort, undefined)
  assert.equal(warnings.length, 2)
  assert.deepEqual(capturedUsage, { inputTokens: 80, outputTokens: 20, reasoningTokens: 0, totalTokens: 100 })

  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})
