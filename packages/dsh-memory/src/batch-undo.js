import { randomUUID } from 'node:crypto'
import { computeContentHash } from './guard.js'
import { atomicWriteFile } from './util.js'

export function generateBatchId(kind, logicalDate) {
  const cleanKind = String(kind || 'dream').trim().toLowerCase()
  const compactDate = String(logicalDate || '').replaceAll('-', '') || '00000000'
  return `${cleanKind}-${compactDate}-${randomUUID().slice(0, 6)}`
}

export function createBatchUndoApi({
  config,
  store,
  profileApi,
  entityApi,
  lessonApi,
  bufferApi,
  commitmentsApi,
  contextApi,
  clock = { now: () => Date.now() },
}) {
  function recordBatch({
    batchId,
    kind = 'dream',
    scope = 'default',
    logicalDate = '',
    summary = '',
    operations = [],
  } = {}) {
    if (!store?.insertBatchAudit || !Array.isArray(operations) || operations.length === 0) {
      return null
    }
    const id = batchId || generateBatchId(kind, logicalDate)
    store.insertBatchAudit({
      batchId: id,
      kind,
      scope,
      logicalDate,
      status: 'applied',
      summary,
      operations,
      createdAt: clock.now(),
    })
    return {
      batchId: id,
      kind,
      scope,
      logicalDate,
      count: operations.length,
    }
  }

  function listBatches({ scope, kind, status, limit = 10 } = {}) {
    if (!store?.listBatchAudits) return []
    return store.listBatchAudits({ scope, kind, status, limit })
  }

  function getBatch(batchId) {
    if (!store?.getBatchAudit) return undefined
    return store.getBatchAudit(batchId)
  }

  async function undoProfileOp(op, { batchId, restored, skippedConflicts }) {
    if (!profileApi) return
    const maxTokens = config?.sections?.profile?.maxTokens ?? 2000
    const nowIso = new Date(clock.now()).toISOString()

    if (op.op === 'add') {
      const currentRaw = profileApi.readProfile(config.home)
      const entries = profileApi.parseProfileEntries(currentRaw)
      const current = entries.find(e => e.id === op.entryId)
      if (!current) return
      if (op.contentHash && computeContentHash(current.content) !== op.contentHash) {
        skippedConflicts.push({ type: 'profile', target: op.entryId, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const res = await profileApi.applyProfileMutation(
        config.home,
        { op: 'retire', targetId: op.entryId, reason: `batch_rollback:${batchId}` },
        { maxTokens, allowPinned: true, recordRetired: false, nowIso },
      )
      if (res.ok) restored.push({ type: 'profile', op: 'retire', target: op.entryId })
      else skippedConflicts.push({ type: 'profile', target: op.entryId, reason: res.reason })
      return
    }

    if (op.op === 'replace') {
      const prev = op.previousEntry
      if (!prev?.id) return
      const currentRaw = profileApi.readProfile(config.home)
      const entries = profileApi.parseProfileEntries(currentRaw)
      const current = entries.find(e => e.id === op.entryId)
      if (!current) {
        skippedConflicts.push({ type: 'profile', target: op.entryId, reason: 'TARGET_MISSING' })
        return
      }
      if (op.contentHash && computeContentHash(current.content) !== op.contentHash) {
        skippedConflicts.push({ type: 'profile', target: op.entryId, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const lines = currentRaw.split(/\r?\n/)
      lines[current.lineIndex] = `- ${String(prev.content).trim()}${profileApi.formatProfileMeta(prev)}`
      const nextRaw = `${lines.join('\n').replace(/\n+$/, '')}\n`
      await atomicWriteFile(profileApi.profilePath(config.home), nextRaw)
      restored.push({ type: 'profile', op: 'restore_replace', target: prev.id, retiredReplacement: op.entryId })
      return
    }

    if (op.op === 'retire') {
      const prev = op.previousEntry
      if (!prev?.id) return
      const entries = profileApi.parseProfileEntries(profileApi.readProfile(config.home))
      if (entries.some(e => e.id === prev.id)) return
      const res = await profileApi.applyProfileMutation(
        config.home,
        {
          op: 'add',
          id: prev.id,
          section: prev.section,
          content: prev.content,
          added: prev.added || '',
          source: prev.source || 'manual',
          supersedes: prev.supersedes,
          expires: prev.expires,
          pinned: prev.pinned === true,
        },
        { maxTokens, allowPinned: true, recordRetired: false, nowIso },
      )
      if (res.ok) restored.push({ type: 'profile', op: 'restore_retire', target: prev.id })
      else skippedConflicts.push({ type: 'profile', target: prev.id, reason: res.reason })
    }
  }

  async function undoEntityOp(op, { restored, skippedConflicts }) {
    if (!entityApi) return
    const slugOrName = op.slug || op.name
    if (!slugOrName) return

    if (op.op === 'add') {
      const card = entityApi.readEntity(config.home, slugOrName)
      if (!card) return
      const fact = card.facts.find(f => f.id === op.factId)
      if (!fact) return
      if (op.contentHash && computeContentHash(fact.content) !== op.contentHash) {
        skippedConflicts.push({ type: 'entity', target: `${card.slug}:${op.factId}`, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const res = await entityApi.upsertEntity(config.home, {
        name: card.slug,
        op: 'retire',
        targetId: op.factId,
        allowPinned: true,
      })
      if (!res.ok) {
        skippedConflicts.push({ type: 'entity', target: `${card.slug}:${op.factId}`, reason: res.reason })
        return
      }
      if (op.createdCard && (res.entity?.facts?.length ?? 0) === 0) {
        await entityApi.deleteEntity(config.home, card.slug, { force: true })
      }
      restored.push({ type: 'entity', op: 'retire', target: `${card.slug}:${op.factId}` })
      return
    }

    if (op.op === 'replace') {
      const prev = op.previousFact
      if (!prev?.id) return
      const card = entityApi.readEntity(config.home, slugOrName)
      const idx = card?.facts?.findIndex(f => f.id === op.factId) ?? -1
      if (!card || idx === -1) {
        skippedConflicts.push({ type: 'entity', target: `${slugOrName}:${op.factId}`, reason: 'TARGET_MISSING' })
        return
      }
      if (op.contentHash && computeContentHash(card.facts[idx].content) !== op.contentHash) {
        skippedConflicts.push({ type: 'entity', target: `${card.slug}:${op.factId}`, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const nextCard = {
        ...card,
        facts: card.facts.map((f, i) => (i === idx ? { ...prev } : f)),
      }
      const markdown = entityApi.serializeEntityMarkdown(nextCard)
      await atomicWriteFile(entityApi.entityPath(config.home, card.slug), markdown)
      entityApi.invalidateEntityCache(config.home, card.slug)
      restored.push({ type: 'entity', op: 'restore_replace', target: `${card.slug}:${prev.id}` })
      return
    }

    if (op.op === 'retire') {
      const prev = op.previousFact
      if (!prev?.id) return
      const card = entityApi.readEntity(config.home, slugOrName)
      if (card?.facts?.some(f => f.id === prev.id)) return
      const res = await entityApi.upsertEntity(config.home, {
        name: op.name || slugOrName,
        id: prev.id,
        op: 'add',
        content: prev.content,
        added: prev.added || '',
        source: prev.source || 'manual',
        supersedes: prev.supersedes,
        pinned: prev.pinned === true,
      })
      if (res.ok) restored.push({ type: 'entity', op: 'restore_retire', target: `${res.slug}:${prev.id}` })
      else skippedConflicts.push({ type: 'entity', target: `${slugOrName}:${prev.id}`, reason: res.reason })
    }
  }

  async function undoLessonOp(op, { restored, skippedConflicts }) {
    if (!lessonApi) return
    const slugOrName = op.slug || op.name
    if (!slugOrName) return

    if (op.op === 'add') {
      const card = lessonApi.readLesson(config.home, slugOrName)
      if (!card) return
      const entry = card.entries.find(e => e.id === op.entryId)
      if (!entry) return
      if (op.contentHash && computeContentHash(entry.content) !== op.contentHash) {
        skippedConflicts.push({ type: 'lesson', target: `${card.slug}:${op.entryId}`, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const res = await lessonApi.upsertLesson(config.home, {
        name: card.slug,
        op: 'retire',
        targetId: op.entryId,
        allowPinned: true,
      })
      if (!res.ok) {
        skippedConflicts.push({ type: 'lesson', target: `${card.slug}:${op.entryId}`, reason: res.reason })
        return
      }
      if (op.createdCard && (res.lesson?.entries?.length ?? 0) === 0) {
        await lessonApi.deleteLesson(config.home, card.slug, { force: true })
      }
      restored.push({ type: 'lesson', op: 'retire', target: `${card.slug}:${op.entryId}` })
      return
    }

    if (op.op === 'replace') {
      const prev = op.previousEntry
      if (!prev?.id) return
      const card = lessonApi.readLesson(config.home, slugOrName)
      const idx = card?.entries?.findIndex(e => e.id === op.entryId) ?? -1
      if (!card || idx === -1) {
        skippedConflicts.push({ type: 'lesson', target: `${slugOrName}:${op.entryId}`, reason: 'TARGET_MISSING' })
        return
      }
      if (op.contentHash && computeContentHash(card.entries[idx].content) !== op.contentHash) {
        skippedConflicts.push({ type: 'lesson', target: `${card.slug}:${op.entryId}`, reason: 'MODIFIED_EXTERNALLY' })
        return
      }
      const nextCard = {
        ...card,
        entries: card.entries.map((e, i) => (i === idx ? { ...prev } : e)),
      }
      const markdown = lessonApi.serializeLessonMarkdown(nextCard)
      await atomicWriteFile(lessonApi.lessonPath(config.home, card.slug), markdown)
      lessonApi.invalidateLessonCache(config.home, card.slug)
      restored.push({ type: 'lesson', op: 'restore_replace', target: `${card.slug}:${prev.id}` })
      return
    }

    if (op.op === 'retire') {
      const prev = op.previousEntry
      if (!prev?.id) return
      const card = lessonApi.readLesson(config.home, slugOrName)
      if (card?.entries?.some(e => e.id === prev.id)) return
      const res = await lessonApi.upsertLesson(config.home, {
        name: op.name || slugOrName,
        id: prev.id,
        op: 'add',
        content: prev.content,
        added: prev.added || '',
        source: prev.source || 'manual',
        supersedes: prev.supersedes,
        expires: prev.expires,
        pinned: prev.pinned === true,
      })
      if (res.ok) restored.push({ type: 'lesson', op: 'restore_retire', target: `${res.slug}:${prev.id}` })
      else skippedConflicts.push({ type: 'lesson', target: `${slugOrName}:${prev.id}`, reason: res.reason })
    }
  }

  async function undoBufferProposalOp(op, { batchId, restored, skippedConflicts }) {
    if (!bufferApi || !op.bufferId) return
    const current = store?.getBufferItem?.(op.bufferId)
      ?? bufferApi.listItems({ scope: op.scope ?? 'default' }).find(i => i.id === op.bufferId)
    if (!current) return
    if (current.status === 'rejected') return
    if (current.status === 'committed') {
      skippedConflicts.push({ type: 'buffer_proposal', target: op.bufferId, reason: 'ALREADY_COMMITTED' })
      return
    }
    const rejected = await bufferApi.updateStatuses([op.bufferId], 'rejected', {
      by: 'batch-rollback',
      reason: `rollback:${batchId}`,
    })
    if (rejected.length > 0) {
      restored.push({ type: 'buffer_proposal', op: 'reject', target: op.bufferId })
    }
  }

  function undoCommitmentOp(op, { batchId, restored, skippedConflicts }) {
    if (!commitmentsApi || !op.commitmentId) return
    const scope = op.scope ?? 'default'
    const items = commitmentsApi.listCommitments({ scope, statuses: ['open', 'done', 'dismissed'] })
    const current = items.find(i => i.id === op.commitmentId)
    if (!current) return

    if (op.op === 'open') {
      if (current.status === 'dismissed') return
      if (current.status !== 'open') {
        skippedConflicts.push({ type: 'commitment', target: op.commitmentId, reason: `STATUS_${current.status.toUpperCase()}` })
        return
      }
      const res = commitmentsApi.updateCommitmentStatus([op.commitmentId], 'dismissed', {
        scope,
        reason: `rollback:${batchId}`,
      })
      if (res.updated.length > 0) {
        restored.push({ type: 'commitment', op: 'dismiss', target: op.commitmentId })
      }
      return
    }

    if (op.op === 'close') {
      if (current.status !== 'done') {
        skippedConflicts.push({ type: 'commitment', target: op.commitmentId, reason: `STATUS_${current.status.toUpperCase()}` })
        return
      }
      const res = commitmentsApi.updateCommitmentStatus([op.commitmentId], 'open', {
        scope,
        reason: `rollback:${batchId}`,
      })
      if (res.updated.length > 0) {
        restored.push({ type: 'commitment', op: 'reopen', target: op.commitmentId })
      }
    }
  }

  async function rollbackBatch(batchId) {
    const cleanId = String(batchId ?? '').trim()
    if (!cleanId) return { ok: false, reason: 'BATCH_ID_REQUIRED' }
    if (!store?.getBatchAudit) return { ok: false, reason: 'BATCH_AUDIT_UNAVAILABLE' }

    const batch = store.getBatchAudit(cleanId)
    if (!batch) {
      return { ok: false, reason: 'BATCH_NOT_FOUND', batchId: cleanId }
    }
    if (batch.status === 'undone') {
      return {
        ok: true,
        alreadyUndone: true,
        batchId: cleanId,
        kind: batch.kind,
        restoredCount: 0,
        restored: [],
        skippedConflicts: [],
      }
    }

    const restored = []
    const skippedConflicts = []
    const ops = Array.isArray(batch.operations) ? batch.operations : []

    for (let i = ops.length - 1; i >= 0; i -= 1) {
      const op = ops[i]
      if (!op || typeof op !== 'object') continue
      if (op.type === 'profile') {
        await undoProfileOp(op, { batchId: cleanId, restored, skippedConflicts })
      } else if (op.type === 'entity') {
        await undoEntityOp(op, { restored, skippedConflicts })
      } else if (op.type === 'lesson') {
        await undoLessonOp(op, { restored, skippedConflicts })
      } else if (op.type === 'buffer_proposal') {
        await undoBufferProposalOp(op, { batchId: cleanId, restored, skippedConflicts })
      } else if (op.type === 'commitment') {
        undoCommitmentOp(op, { batchId: cleanId, restored, skippedConflicts })
      }
    }

    store.markBatchAuditUndone(cleanId, { undoneAt: clock.now(), status: 'undone' })
    contextApi?.invalidateSnapshots?.()

    return {
      ok: true,
      alreadyUndone: false,
      batchId: cleanId,
      kind: batch.kind,
      restoredCount: restored.length,
      restored,
      skippedConflicts,
    }
  }

  return {
    recordBatch,
    listBatches,
    getBatch,
    rollbackBatch,
  }
}
