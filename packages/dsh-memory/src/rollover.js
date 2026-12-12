import { extractJournalHighlights } from './briefing.js'
import { clipText, logicalDateOf } from './util.js'

const DEFAULT_LEASE_MS = 10 * 60_000
const DEFAULT_MAX_PERMANENT_ATTEMPTS = 3
const DEFAULT_READY_CATCHUP_DELAY_MS = 3_000
const DEFAULT_BACKOFF_BASE_MS = 30_000
const DEFAULT_BACKOFF_MAX_MS = 30 * 60_000

const RECOVERABLE_ERROR_RE = /ACCOUNT_SIGN_IN_REQUIRED|SIGN_IN|UNAUTHORIZED|AUTH|401|403|429|RATE_LIMIT|QUOTA|TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|FETCH FAILED|NETWORK|502|503|504|EMPTY DIGEST|ABORTED|NO LLM PROVIDER\/MODEL RESOLVED/i

export function classifyRolloverError(error) {
  const haystack = `${String(error?.code ?? '')} ${String(error?.message ?? error ?? '')}`
  return RECOVERABLE_ERROR_RE.test(haystack) ? 'recoverable' : 'permanent'
}

export function computeBackoffMs(attempts, { baseMs = DEFAULT_BACKOFF_BASE_MS, maxMs = DEFAULT_BACKOFF_MAX_MS } = {}) {
  const exp = Math.max(0, (Number(attempts) || 1) - 1)
  return Math.min(maxMs, baseMs * (2 ** exp))
}

export function createRolloverApi({
  ctx,
  config,
  store,
  digestApi,
  contextApi,
  journalApi,
  bufferApi,
  dreamApi,
  clock = { now: () => Date.now() },
  leaseMs = DEFAULT_LEASE_MS,
  maxPermanentAttempts = DEFAULT_MAX_PERMANENT_ATTEMPTS,
  readyCatchupDelayMs = DEFAULT_READY_CATCHUP_DELAY_MS,
  backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
  backoffMaxMs = DEFAULT_BACKOFF_MAX_MS,
  onRollover,
  warn = () => {},
}) {
  let lastActivityAt = clock.now()
  let running = null
  let readyTimer = null

  function configuredScopes() {
    const raw = Array.isArray(config.ingest?.includeScopes) ? config.ingest.includeScopes : []
    const cleaned = [...new Set(raw.map(s => String(s ?? '').trim()).filter(Boolean))]
    return cleaned.length > 0 ? cleaned : ['default']
  }

  function resolveTargetScopes({ scope, scopes } = {}) {
    if (typeof scope === 'string' && scope.trim() !== '') {
      return [scope.trim()]
    }
    if (Array.isArray(scopes) && scopes.length > 0) {
      const cleaned = [...new Set(scopes.map(s => String(s ?? '').trim()).filter(Boolean))]
      if (cleaned.length > 0) return cleaned
    }
    return configuredScopes()
  }

  function buildRolloverPayload(date, scope, digestResult) {
    const journalPath = digestResult?.path ?? journalApi?.journalPath?.(config.home, date, { scope }) ?? null
    const rawJournal = journalApi?.readJournal?.(config.home, date, { scope }) ?? ''
    const highlights = rawJournal
      ? extractJournalHighlights(rawJournal)
      : {
        title: `# ${date} 日报`,
        happened: [],
        decisions: [],
        changes: [],
        lessons: [],
        openQuestions: [],
        entities: [],
        hasContent: false,
      }
    const pendingBufferCount = bufferApi?.listItems?.({ scope, statuses: ['pending'] })?.length ?? 0
    const summaryLines = [
      ...highlights.decisions.slice(0, 2).map(line => `决定：${line}`),
      ...highlights.lessons.slice(0, 2).map(line => `教训：${line}`),
      ...highlights.openQuestions.slice(0, 2).map(line => `待办/未决：${line}`),
    ]
    if (summaryLines.length === 0) {
      summaryLines.push(...highlights.happened.slice(0, 2))
    }
    return {
      date,
      scope,
      journalPath,
      summary: {
        title: highlights.title || `# ${date} 日报`,
        highlights,
        pendingBufferCount,
        text: clipText(summaryLines.join('\n'), 500),
      },
    }
  }

  function touchActivity(atMs = clock.now()) {
    if (atMs > lastActivityAt) lastActivityAt = atMs
  }

  function currentLogicalDate() {
    return logicalDateOf(clock.now(), {
      timeZone: config.timeZone,
      dayStartHour: config.dayStartHour,
    })
  }

  function isIdleEnough() {
    return clock.now() - lastActivityAt >= config.idleMinutes * 60_000
  }

  async function maybeRunDream({ isStartup = false, isReadyWake = false, didRollover = false, scope = 'default' } = {}) {
    const allowed = isIdleEnough() || isReadyWake || (isStartup && didRollover)
    if (!allowed || !dreamApi || config.dream?.enabled === false) return null
    try {
      if (!dreamApi.shouldRunDream({ scope, isIdle: true })) return null
      return await dreamApi.runDream({ scope, dryRun: false })
    } catch (error) {
      warn('dsh-memory: idle dream run failed: %s', error?.message ?? error)
      return { ok: false, error: error?.message ?? String(error) }
    }
  }

  async function maybeRunMicroDream(isStartup, scope) {
    if (isStartup || !dreamApi?.shouldRunMicroDream || !dreamApi?.runMicroDream) return null
    try {
      if (!dreamApi.shouldRunMicroDream({ scope })) return null
      return await dreamApi.runMicroDream({ scope, dryRun: false })
    } catch (error) {
      warn('dsh-memory: micro dream run failed: %s', error?.message ?? error)
      return { ok: false, error: error?.message ?? String(error) }
    }
  }

  function listActionableEntries(today, scope, nowMs, { respectBackoff = false } = {}) {
    const rawEntries = typeof store.listPendingRolloverEntries === 'function'
      ? store.listPendingRolloverEntries(today, scope)
      : store.listPendingRolloverDates(today, scope).map(logicalDate => ({
        logicalDate,
        status: 'pending',
        attempts: 0,
        error: null,
        errorKind: null,
        leaseExpiresAt: null,
        nextRetryAt: null,
      }))

    return rawEntries.filter((entry) => {
      if (entry.status === 'running' && typeof entry.leaseExpiresAt === 'number' && entry.leaseExpiresAt > nowMs) {
        return false
      }
      if (entry.status === 'failed' && entry.errorKind === 'permanent' && (entry.attempts ?? 0) >= maxPermanentAttempts) {
        return false
      }
      if (respectBackoff && typeof entry.nextRetryAt === 'number' && entry.nextRetryAt > nowMs) {
        return false
      }
      return true
    })
  }

  async function processSingleScope({ isStartup = false, isReadyWake = false, respectBackoff = false, scope = 'default' } = {}) {
    const today = currentLogicalDate()
    const nowMs = clock.now()
    const entries = listActionableEntries(today, scope, nowMs, {
      respectBackoff: respectBackoff && !isStartup && !isReadyWake,
    })

    if (entries.length === 0) {
      const dream = await maybeRunDream({ isStartup, isReadyWake, didRollover: false, scope })
      const microDream = dream ? null : await maybeRunMicroDream(isStartup, scope)
      return {
        rolledOver: [],
        failed: [],
        ...(dream ? { dream } : {}),
        ...(microDream ? { microDream } : {}),
      }
    }

    if (!isStartup && !isReadyWake && !isIdleEnough()) {
      return { rolledOver: [], failed: [], waitingIdle: true }
    }

    const rolledOver = []
    const failed = []

    for (const entry of entries) {
      const date = entry.logicalDate
      const attemptNow = clock.now()
      const lease = typeof store.tryAcquireRolloverLease === 'function'
        ? store.tryAcquireRolloverLease(date, scope, { nowMs: attemptNow, leaseMs })
        : (() => {
          const prev = store.getRolloverState(date, scope)
          const attempts = (prev?.attempts ?? 0) + 1
          store.setRolloverState(date, scope, { status: 'running', attempts, error: null })
          return { acquired: true, attempts }
        })()

      if (!lease.acquired) continue
      const attempts = lease.attempts

      try {
        const res = await digestApi.generateDailyDigest(date, { scope, force: false })
        const doneAt = clock.now()
        store.setRolloverState(date, scope, {
          status: 'done',
          attempts,
          error: null,
          errorKind: null,
          leaseExpiresAt: null,
          nextRetryAt: null,
          completedAt: doneAt,
          updatedAt: doneAt,
        })
        rolledOver.push({ date, skipped: res.skipped })
        if (!res.skipped) {
          contextApi?.invalidateSnapshots?.()
          const eventPayload = buildRolloverPayload(date, scope, res)
          try {
            ctx?.emit?.('dsh-memory/day-rolled-over', eventPayload)
          } catch {}
          try {
            await onRollover?.(eventPayload)
          } catch (hookError) {
            warn('dsh-memory: onRollover hook failed for %s: %s', date, hookError?.message ?? hookError)
          }
        }
      } catch (error) {
        const message = error?.message ?? String(error)
        const errorKind = classifyRolloverError(error)
        const failAt = clock.now()
        const exhaustedPermanent = errorKind === 'permanent' && attempts >= maxPermanentAttempts
        const nextRetryAt = exhaustedPermanent
          ? null
          : failAt + computeBackoffMs(attempts, { baseMs: backoffBaseMs, maxMs: backoffMaxMs })
        store.setRolloverState(date, scope, {
          status: 'failed',
          attempts,
          error: message,
          errorKind,
          leaseExpiresAt: null,
          nextRetryAt,
          updatedAt: failAt,
        })
        failed.push({ date, error: message, errorKind, attempts })
        warn('dsh-memory: rollover failed for %s (%s, attempt %d): %s', date, errorKind, attempts, message)
        if (errorKind === 'recoverable') {
          break
        }
      }
    }

    const dream = await maybeRunDream({
      isStartup,
      isReadyWake,
      didRollover: rolledOver.some(item => !item.skipped),
      scope,
    })
    return { rolledOver, failed, ...(dream ? { dream } : {}) }
  }

  async function processPendingDates(options = {}) {
    const targetScopes = resolveTargetScopes(options)
    if (targetScopes.length === 1) {
      return await processSingleScope({ ...options, scope: targetScopes[0] })
    }

    const byScope = {}
    const rolledOver = []
    const failed = []
    let anyWaitingIdle = false
    let firstDream = null
    let firstMicroDream = null

    for (const s of targetScopes) {
      try {
        const res = await processSingleScope({ ...options, scope: s })
        byScope[s] = res
        for (const r of res.rolledOver ?? []) rolledOver.push({ ...r, scope: s })
        for (const f of res.failed ?? []) failed.push({ ...f, scope: s })
        if (res.waitingIdle) anyWaitingIdle = true
        if (!firstDream && res.dream) firstDream = res.dream
        if (!firstMicroDream && res.microDream) firstMicroDream = res.microDream
      } catch (error) {
        const message = error?.message ?? String(error)
        warn('dsh-memory: rollover failed unexpectedly for scope %s: %s', s, message)
        const errRes = { rolledOver: [], failed: [{ error: message, scope: s }] }
        byScope[s] = errRes
        failed.push({ error: message, scope: s })
      }
    }

    return {
      rolledOver,
      failed,
      byScope,
      ...(anyWaitingIdle && rolledOver.length === 0 && failed.length === 0 ? { waitingIdle: true } : {}),
      ...(firstDream ? { dream: firstDream } : {}),
      ...(firstMicroDream ? { microDream: firstMicroDream } : {}),
    }
  }

  function checkAndRollover(options = {}) {
    if (running) return running
    running = processPendingDates(options).finally(() => {
      running = null
    })
    return running
  }

  function stopReadyTimer() {
    if (readyTimer !== null) {
      clearTimeout(readyTimer)
      readyTimer = null
    }
  }

  function notifyModelReady(options = {}) {
    if (readyTimer !== null || running !== null) return false
    const targetScopes = resolveTargetScopes(options)
    const today = currentLogicalDate()
    const nowMs = clock.now()
    const shouldWake = targetScopes.some((s) => {
      const hasPending = listActionableEntries(today, s, nowMs, { respectBackoff: false }).length > 0
      const needsDream = Boolean(dreamApi && config.dream?.enabled !== false && dreamApi.shouldRunDream?.({ scope: s, isIdle: true }))
      return hasPending || needsDream
    })
    if (!shouldWake) return false

    const delayMs = Math.max(0, readyCatchupDelayMs)
    const wakeOpts = typeof options.scope === 'string' && options.scope.trim() !== ''
      ? { isReadyWake: true, respectBackoff: false, scope: options.scope.trim() }
      : { isReadyWake: true, respectBackoff: false, scopes: targetScopes }
    readyTimer = setTimeout(() => {
      readyTimer = null
      void checkAndRollover(wakeOpts)
        .catch(err => warn('dsh-memory: readiness catch-up error: %s', err?.message ?? err))
    }, delayMs)
    readyTimer.unref?.()
    return true
  }

  function startTimer() {
    if (config.rolloverCheckIntervalMs <= 0) return () => stopReadyTimer()
    const timer = setInterval(() => {
      void checkAndRollover({ isStartup: false, respectBackoff: true })
        .catch(err => warn('dsh-memory: timer rollover error: %s', err))
    }, config.rolloverCheckIntervalMs)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      stopReadyTimer()
    }
  }

  return {
    touchActivity,
    currentLogicalDate,
    isIdleEnough,
    checkAndRollover,
    notifyModelReady,
    stopReadyTimer,
    startTimer,
    getLastActivityAt: () => lastActivityAt,
  }
}
