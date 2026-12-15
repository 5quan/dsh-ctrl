// High-EQ Attention Manager (dsh-ctrl#36 P1):
// - Deterministic 3-tier routing (`urgent` / `normal` / `silent`) across all ctrl notification emitters.
// - Quiet Hours with overnight wrap & urgent penetration for blocking approvals, failures, waiting_user, and imminent deadlines.
// - Per-event cooldown anti-spam throttling & silent-queue rollup into next-day morning briefing.
// - Preserves `tickets.sqlite` lazy-creation invariant: prefs live in `state.prefs.attention`; ctrl_meta is touched only when a store exists.
import { randomUUID } from 'node:crypto'

export const ATTENTION_META_KEY = 'attention_state_v1'
export const IMMINENT_DEADLINE_MS = 2 * 60 * 60 * 1000
export const MAX_COOLDOWNS = 200
export const MAX_SILENT_ITEMS = 50
export const MAX_NORMAL_NOTICES = 50

export const DEFAULT_ATTENTION_PREFS = Object.freeze({
  quietHoursEnabled: false,
  quietStart: '23:00',
  quietEnd: '08:00',
  timeZone: '',
  cooldownMinutes: 30,
})

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const TOP_PREF_KEYS = new Set(['quietHoursEnabled', 'quietStart', 'quietEnd', 'timeZone', 'cooldownMinutes'])

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })

export function parseClockMinutes(hhmm) {
  if (typeof hhmm !== 'string') return null
  const trimmed = hhmm.trim()
  const match = HHMM_RE.exec(trimmed)
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string') return false
  const clean = tz.trim()
  if (clean === '') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: clean })
    return true
  } catch {
    return false
  }
}

export function normalizeAttentionPrefs(raw, fallback = DEFAULT_ATTENTION_PREFS) {
  const base = {
    quietHoursEnabled: fallback.quietHoursEnabled === true,
    quietStart: parseClockMinutes(fallback.quietStart) !== null ? fallback.quietStart.trim() : DEFAULT_ATTENTION_PREFS.quietStart,
    quietEnd: parseClockMinutes(fallback.quietEnd) !== null ? fallback.quietEnd.trim() : DEFAULT_ATTENTION_PREFS.quietEnd,
    timeZone: typeof fallback.timeZone === 'string' ? fallback.timeZone.trim() : '',
    cooldownMinutes: Number.isInteger(fallback.cooldownMinutes) && fallback.cooldownMinutes >= 0 && fallback.cooldownMinutes <= 1440
      ? fallback.cooldownMinutes
      : DEFAULT_ATTENTION_PREFS.cooldownMinutes,
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  if (typeof raw.quietHoursEnabled === 'boolean') base.quietHoursEnabled = raw.quietHoursEnabled
  if (parseClockMinutes(raw.quietStart) !== null) base.quietStart = raw.quietStart.trim()
  if (parseClockMinutes(raw.quietEnd) !== null) base.quietEnd = raw.quietEnd.trim()
  if (typeof raw.timeZone === 'string' && isValidTimeZone(raw.timeZone)) base.timeZone = raw.timeZone.trim()
  if (Number.isInteger(raw.cooldownMinutes) && raw.cooldownMinutes >= 0 && raw.cooldownMinutes <= 1440) {
    base.cooldownMinutes = raw.cooldownMinutes
  }
  return base
}

export function validateAttentionPatch(patch, current = DEFAULT_ATTENTION_PREFS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw invalid('Attention preferences payload must be an object.')
  }
  for (const key of Object.keys(patch)) {
    if (!TOP_PREF_KEYS.has(key)) {
      throw invalid(`Unknown attention preference field "${key}".`)
    }
  }
  const next = normalizeAttentionPrefs(current)
  if (patch.quietHoursEnabled !== undefined) {
    if (typeof patch.quietHoursEnabled !== 'boolean') {
      throw invalid('quietHoursEnabled must be a boolean.')
    }
    next.quietHoursEnabled = patch.quietHoursEnabled
  }
  if (patch.quietStart !== undefined) {
    if (typeof patch.quietStart !== 'string' || parseClockMinutes(patch.quietStart) === null) {
      throw invalid('quietStart must be in HH:MM (00:00-23:59) format.')
    }
    next.quietStart = patch.quietStart.trim()
  }
  if (patch.quietEnd !== undefined) {
    if (typeof patch.quietEnd !== 'string' || parseClockMinutes(patch.quietEnd) === null) {
      throw invalid('quietEnd must be in HH:MM (00:00-23:59) format.')
    }
    next.quietEnd = patch.quietEnd.trim()
  }
  if (patch.timeZone !== undefined) {
    if (typeof patch.timeZone !== 'string' || !isValidTimeZone(patch.timeZone)) {
      throw invalid('timeZone must be an empty string or a valid IANA timezone.')
    }
    next.timeZone = patch.timeZone.trim()
  }
  if (patch.cooldownMinutes !== undefined) {
    if (!Number.isInteger(patch.cooldownMinutes) || patch.cooldownMinutes < 0 || patch.cooldownMinutes > 1440) {
      throw invalid('cooldownMinutes must be an integer between 0 and 1440.')
    }
    next.cooldownMinutes = patch.cooldownMinutes
  }
  return next
}

function localMinutesOf(nowMs, timeZone) {
  const options = { hour: '2-digit', minute: '2-digit', hour12: false }
  if (timeZone) options.timeZone = timeZone
  try {
    const parts = new Intl.DateTimeFormat('en-GB', options).formatToParts(new Date(nowMs))
    const hourRaw = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
    const minuteRaw = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
    return (hourRaw % 24) * 60 + (minuteRaw % 60)
  } catch {
    const d = new Date(nowMs)
    return d.getHours() * 60 + d.getMinutes()
  }
}

export function isQuietHours(nowMs, prefs, fallbackTimeZone = '') {
  const norm = normalizeAttentionPrefs(prefs)
  if (!norm.quietHoursEnabled) return false
  const start = parseClockMinutes(norm.quietStart)
  const end = parseClockMinutes(norm.quietEnd)
  if (start === null || end === null || start === end) return false
  const tz = norm.timeZone || (isValidTimeZone(fallbackTimeZone) ? String(fallbackTimeZone ?? '').trim() : '')
  const current = localMinutesOf(Number.isFinite(nowMs) ? nowMs : Date.now(), tz)
  if (start < end) {
    return current >= start && current < end
  }
  return current >= start || current < end
}

export function classifyAttention(event = {}, { now = Date.now() } = {}) {
  const source = String(event.source ?? '').trim()
  const kind = String(event.kind ?? '').trim()
  const status = String(event.status ?? '').trim()
  const priority = String(event.priority ?? '').trim()
  const triggerKind = String(event.triggerKind ?? '').trim()
  const hasDecisionCard = Boolean(event.decisionCardId) || kind === 'decision_card'

  if (event.urgent === true || priority === 'urgent') {
    return { tier: 'urgent', reason: 'explicit_urgent' }
  }
  if (kind === 'approval' || kind === 'approval_requested' || Boolean(event.approvalId)) {
    return { tier: 'urgent', reason: 'blocking_approval' }
  }
  if (source === 'worker') {
    if (status === 'waiting_user' && !hasDecisionCard) {
      return { tier: 'urgent', reason: 'waiting_user' }
    }
    if (status === 'failed' || status === 'blocked' || event.circuitBreak === true) {
      return { tier: 'urgent', reason: 'worker_failure_or_blocked' }
    }
  }
  if (source === 'deadline') {
    if (kind === 'overdue') {
      return { tier: 'urgent', reason: 'deadline_overdue' }
    }
    if (kind === 'upcoming') {
      const deadline = Number(event.deadline)
      if (Number.isFinite(deadline) && (deadline - now) <= IMMINENT_DEADLINE_MS) {
        return { tier: 'urgent', reason: 'deadline_imminent' }
      }
      return { tier: 'normal', reason: 'deadline_upcoming' }
    }
    if (kind === 'stalled') {
      return { tier: 'silent', reason: 'stalled_patrol' }
    }
  }
  if ((source === 'scheduled_workflow' || triggerKind === 'schedule') && status === 'done') {
    return { tier: 'silent', reason: 'routine_workflow_done' }
  }
  if (priority === 'low' && status === 'done') {
    return { tier: 'silent', reason: 'low_priority_done' }
  }
  if (hasDecisionCard) {
    return { tier: 'normal', reason: 'decision_card' }
  }
  if (source === 'worker' && (status === 'review' || status === 'done')) {
    return { tier: 'normal', reason: 'worker_review_or_done' }
  }
  if (source === 'event_router') {
    return { tier: 'normal', reason: 'inbound_event' }
  }
  return { tier: 'normal', reason: 'default_normal' }
}

function clipStr(value, max = 240) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function emptyRuntimeState() {
  return {
    cooldowns: {},
    silentQueue: [],
    normalNotices: [],
  }
}

function normalizePersistedState(raw) {
  const base = emptyRuntimeState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  if (raw.cooldowns && typeof raw.cooldowns === 'object' && !Array.isArray(raw.cooldowns)) {
    for (const [k, v] of Object.entries(raw.cooldowns)) {
      if (!v || typeof v !== 'object') continue
      base.cooldowns[k] = {
        lastSentAt: Number(v.lastSentAt) || 0,
        suppressedCount: Number(v.suppressedCount) || 0,
        lastSuppressedAt: Number(v.lastSuppressedAt) || 0,
      }
    }
  }
  if (Array.isArray(raw.silentQueue)) {
    base.silentQueue = raw.silentQueue.filter(item => item && typeof item === 'object' && item.id).slice(0, MAX_SILENT_ITEMS)
  }
  if (Array.isArray(raw.normalNotices)) {
    base.normalNotices = raw.normalNotices.filter(item => item && typeof item === 'object' && item.id).slice(0, MAX_NORMAL_NOTICES)
  }
  return base
}

function trimCooldowns(cooldowns) {
  const entries = Object.entries(cooldowns)
  if (entries.length <= MAX_COOLDOWNS) return cooldowns
  entries.sort((a, b) => (b[1]?.lastSentAt ?? 0) - (a[1]?.lastSentAt ?? 0))
  return Object.fromEntries(entries.slice(0, MAX_COOLDOWNS))
}

function mergeByIdOrKey(existingList, incomingList, maxLen) {
  const out = [...incomingList]
  const seenIds = new Set(out.map(item => item.id))
  for (const item of existingList) {
    if (!seenIds.has(item.id)) {
      out.push(item)
      seenIds.add(item.id)
    }
  }
  return out.slice(0, maxLen)
}

export function createAttentionManager(rt, overrides = {}) {
  const clock = overrides.clock ?? { now: () => Date.now() }
  let state = emptyRuntimeState()
  let hydratedFromStore = false
  let localPrefsOverride = null

  function configDefaults() {
    return normalizeAttentionPrefs(rt.config?.ctrl?.attention, DEFAULT_ATTENTION_PREFS)
  }

  function getPrefs() {
    const base = configDefaults()
    const stored = rt.state?.prefs?.attention ?? localPrefsOverride
    return normalizeAttentionPrefs(stored, base)
  }

  function fallbackTimeZone() {
    return rt.config?.timeZone ?? rt.config?.ctrl?.timeZone ?? ''
  }

  function isQuietNow(now = clock.now()) {
    return isQuietHours(now, getPrefs(), fallbackTimeZone())
  }

  function ensureHydrated() {
    if (hydratedFromStore || rt.hasTicketStore?.() !== true) return
    try {
      const saved = rt.openTicketStore().getMeta(ATTENTION_META_KEY)
      hydratedFromStore = true
      if (!saved) return
      const persisted = normalizePersistedState(saved)
      state.cooldowns = trimCooldowns({ ...persisted.cooldowns, ...state.cooldowns })
      state.silentQueue = mergeByIdOrKey(state.silentQueue, persisted.silentQueue, MAX_SILENT_ITEMS)
      state.normalNotices = mergeByIdOrKey(state.normalNotices, persisted.normalNotices, MAX_NORMAL_NOTICES)
    } catch (error) {
      rt.warn?.('ds-bot: loading attention state failed: %s', error?.message ?? error)
    }
  }

  function persistIfStoreExists(now = clock.now()) {
    if (rt.hasTicketStore?.() !== true) return
    try {
      state.cooldowns = trimCooldowns(state.cooldowns)
      rt.openTicketStore().setMeta(ATTENTION_META_KEY, state, now)
      hydratedFromStore = true
    } catch (error) {
      rt.warn?.('ds-bot: persisting attention state failed: %s', error?.message ?? error)
    }
  }

  async function setPrefs(patch, { now = clock.now() } = {}) {
    const next = validateAttentionPatch(patch, getPrefs())
    if (rt.state && typeof rt.state === 'object') {
      rt.state.prefs ??= {}
      rt.state.prefs.attention = { ...next }
    } else {
      localPrefsOverride = { ...next }
    }
    await rt.save?.()
    return {
      prefs: next,
      quietNow: isQuietHours(now, next, fallbackTimeZone()),
    }
  }

  function upsertSilentItem(event, { originalTier, reason, now }) {
    const eventKey = clipStr(event.eventKey, 160)
    const idx = eventKey
      ? state.silentQueue.findIndex(item => !item.deliveredAt && item.eventKey === eventKey)
      : -1
    if (idx !== -1) {
      const prev = state.silentQueue[idx]
      const updated = {
        ...prev,
        summary: clipStr(event.summary, 240) || prev.summary,
        reason,
        originalTier,
        occurrences: (prev.occurrences ?? 1) + 1,
        updatedAt: now,
      }
      state.silentQueue.splice(idx, 1)
      state.silentQueue.unshift(updated)
      return updated.id
    }
    const id = `att-${randomUUID().slice(0, 8)}`
    state.silentQueue.unshift({
      id,
      source: clipStr(event.source, 40) || 'ctrl',
      kind: clipStr(event.kind, 40) || 'event',
      ticketId: clipStr(event.ticketId, 60),
      botId: clipStr(event.botId, 60),
      title: clipStr(event.title, 120) || clipStr(event.ticketId, 60) || 'Background event',
      summary: clipStr(event.summary, 240),
      eventKey,
      originalTier,
      reason,
      occurrences: 1,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
      briefingDate: '',
    })
    if (state.silentQueue.length > MAX_SILENT_ITEMS) {
      state.silentQueue = state.silentQueue.slice(0, MAX_SILENT_ITEMS)
    }
    return id
  }

  function upsertNormalNotice(event, { reason, now }) {
    const eventKey = clipStr(event.eventKey, 160)
    const idx = eventKey
      ? state.normalNotices.findIndex(item => !item.readAt && item.eventKey === eventKey)
      : -1
    if (idx !== -1) {
      const prev = state.normalNotices[idx]
      const updated = {
        ...prev,
        summary: clipStr(event.summary, 240) || prev.summary,
        reason,
        occurrences: (prev.occurrences ?? 1) + 1,
        updatedAt: now,
      }
      state.normalNotices.splice(idx, 1)
      state.normalNotices.unshift(updated)
      return updated.id
    }
    const id = `ntc-${randomUUID().slice(0, 8)}`
    state.normalNotices.unshift({
      id,
      source: clipStr(event.source, 40) || 'ctrl',
      kind: clipStr(event.kind, 40) || 'event',
      ticketId: clipStr(event.ticketId, 60),
      botId: clipStr(event.botId, 60),
      title: clipStr(event.title, 120) || clipStr(event.ticketId, 60) || 'Update',
      summary: clipStr(event.summary, 240),
      eventKey,
      reason,
      occurrences: 1,
      createdAt: now,
      updatedAt: now,
      readAt: null,
    })
    if (state.normalNotices.length > MAX_NORMAL_NOTICES) {
      state.normalNotices = state.normalNotices.slice(0, MAX_NORMAL_NOTICES)
    }
    return id
  }

  async function route(event = {}, { deliver, now = clock.now() } = {}) {
    ensureHydrated()
    const prefs = getPrefs()
    const { tier: baseTier, reason: baseReason } = classifyAttention(event, { now })
    const eventKey = clipStr(event.eventKey, 160)
    const cooldownMs = prefs.cooldownMinutes * 60_000
    const rawKind = String(event.kind ?? '').trim()
    const isApprovalEvent = rawKind === 'approval' || rawKind === 'approval_requested' || Boolean(event.approvalId)
    const exemptFromCooldown = event.urgent === true || isApprovalEvent

    let tier = baseTier
    let reason = baseReason
    let throttled = false

    if (!exemptFromCooldown && cooldownMs > 0 && eventKey) {
      const prev = state.cooldowns[eventKey]
      if (prev && prev.lastSentAt > 0 && (now - prev.lastSentAt) < cooldownMs) {
        tier = 'silent'
        reason = 'cooldown_throttled'
        throttled = true
        prev.suppressedCount = (prev.suppressedCount ?? 0) + 1
        prev.lastSuppressedAt = now
      }
    }

    const quietNow = isQuietHours(now, prefs, fallbackTimeZone())
    if (!throttled && quietNow && tier !== 'urgent') {
      if (tier === 'normal') {
        reason = 'quiet_hours_deferred'
      }
      tier = 'silent'
    }

    let id = ''
    let delivered = false
    const shouldPush = tier === 'urgent'

    if (tier === 'urgent') {
      delivered = typeof deliver === 'function' ? Boolean(await deliver()) : true
      if (delivered && eventKey) {
        state.cooldowns[eventKey] = { lastSentAt: now, suppressedCount: 0, lastSuppressedAt: 0 }
      }
    } else if (tier === 'normal') {
      if (event.wakeChiefInChat === true && typeof deliver === 'function') {
        delivered = Boolean(await deliver())
      } else if (!event.representedBy) {
        id = upsertNormalNotice(event, { reason, now })
      }
      if (eventKey) {
        state.cooldowns[eventKey] = { lastSentAt: now, suppressedCount: 0, lastSuppressedAt: 0 }
      }
    } else {
      id = upsertSilentItem(event, { originalTier: baseTier, reason, now })
      if (!throttled && eventKey) {
        state.cooldowns[eventKey] = { lastSentAt: now, suppressedCount: 0, lastSuppressedAt: 0 }
      }
    }

    persistIfStoreExists(now)
    return {
      id,
      tier,
      originalTier: baseTier,
      reason,
      delivered,
      shouldPush,
      quietHours: quietNow,
      throttled,
    }
  }

  function isVisibleToBot(item, botId) {
    if (!botId || !item?.botId) return true
    const owner = rt.botOf?.(item.botId)
    if (owner?.private === true) return item.botId === botId
    return true
  }

  function listUnreadNotices({ botId } = {}) {
    ensureHydrated()
    return state.normalNotices
      .filter(item => !item.readAt && isVisibleToBot(item, botId))
      .map(item => ({ ...item }))
  }

  function ackNotices({ id, all = false, now = clock.now() } = {}) {
    ensureHydrated()
    let acked = 0
    for (const item of state.normalNotices) {
      if (item.readAt) continue
      if (all || (id && item.id === id)) {
        item.readAt = now
        item.updatedAt = now
        acked += 1
      }
    }
    if (acked > 0) persistIfStoreExists(now)
    return { ok: true, acked, remaining: state.normalNotices.filter(item => !item.readAt).length }
  }

  function listBriefingItems({ botId } = {}) {
    ensureHydrated()
    return state.silentQueue
      .filter(item => !item.deliveredAt && isVisibleToBot(item, botId))
      .map(item => ({ ...item }))
  }

  function markBriefingDelivered({ date = '', now = clock.now() } = {}) {
    ensureHydrated()
    let marked = 0
    for (const item of state.silentQueue) {
      if (!item.deliveredAt) {
        item.deliveredAt = now
        item.briefingDate = date
        marked += 1
      }
    }
    if (marked > 0) persistIfStoreExists(now)
    return { ok: true, marked }
  }

  function summary({ now = clock.now() } = {}) {
    ensureHydrated()
    const prefs = getPrefs()
    return {
      prefs,
      quietNow: isQuietHours(now, prefs, fallbackTimeZone()),
      unreadNoticesCount: state.normalNotices.filter(item => !item.readAt).length,
      silentPendingCount: state.silentQueue.filter(item => !item.deliveredAt).length,
    }
  }

  function snapshot({ now = clock.now() } = {}) {
    ensureHydrated()
    const prefs = getPrefs()
    const unreadNotices = listUnreadNotices()
    const silentItems = listBriefingItems()
    return {
      prefs,
      quietNow: isQuietHours(now, prefs, fallbackTimeZone()),
      unreadNotices,
      silentPendingCount: silentItems.length,
      silentItems,
    }
  }

  return {
    getPrefs,
    setPrefs,
    isQuietNow,
    classify: classifyAttention,
    route,
    listUnreadNotices,
    ackNotices,
    listBriefingItems,
    markBriefingDelivered,
    summary,
    snapshot,
  }
}

export function install(rt) {
  rt.attentionManager = createAttentionManager(rt)
}
