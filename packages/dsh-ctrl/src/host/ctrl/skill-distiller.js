// Terminal Ticket skill distillation (#34, #51):
// - Deterministically distills non-trivial `done` Tickets into structured
//   SKILL.md drafts (create or incremental update) and submits a Decision Card.
// - Applies lightweight noise gates (low-signal pure-error, secret guard,
//   rate-limit cooldown, and temporary declined cooldown without permanent ban).
// - Preserves tickets.sqlite lazy creation and deduplicates per ticket id.
import { createHash } from 'node:crypto'
import { normalizeSkillSlug } from './skills.js'
import { MODEL_DIRECTIONS } from './model-routing.js'

const SEEN_META_KEY = 'skill-distiller:seen'
const COOLDOWN_META_KEY = 'skill-distiller:cooldown'
const DECLINED_META_KEY = 'skill-distiller:declined'
const MAX_SEEN = 200
const MAX_COOLDOWN = 100
const MAX_DECLINED = 100
const MIN_GOAL_CHARS = 20
const DEFAULT_COOLDOWN_MS = 2 * 60 * 60_000
const DEFAULT_DECLINED_COOLDOWN_MS = 7 * 24 * 60 * 60_000
const MAX_TRIGGERS = 12

const SKIP_TITLE_PREFIX_RE = /^\[(?:预调研|定时流)\]/
const DEFAULT_PITFALL_PLACEHOLDER = 'No prior rejections or recovery incidents recorded.'
const DEFAULT_CHECKLIST_PLACEHOLDER = 'Verify deliverable files and run relevant test/lint commands before completion.'
const SECRET_PATTERNS = [
  /[?&]token=[^\s&'"]{6,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*['"]?[A-Za-z0-9._/-]{12,}/i,
]

export function hashSkillRaw(raw) {
  return createHash('sha256')
    .update(String(raw ?? '').replace(/\r\n/g, '\n'))
    .digest('hex')
    .slice(0, 16)
}

export function containsSensitiveContent(text) {
  const input = String(text ?? '')
  if (!input) return false
  return SECRET_PATTERNS.some(pattern => pattern.test(input))
}

export function slugifySkillName(title, fallbackId = '') {
  const ascii = normalizeSkillSlug(title)
  if (ascii.length >= 3 && /[a-z]/.test(ascii)) {
    return ascii.slice(0, 48)
  }
  const suffix = createHash('sha256')
    .update(String(title || fallbackId || 'skill'))
    .digest('hex')
    .slice(0, 8)
  return ascii.length > 0 ? `${ascii}-${suffix}`.slice(0, 48) : `skill-${suffix}`
}

export function shouldDistillTicket({ ticket, assignments = [], artifacts = [], force = false } = {}) {
  if (!ticket || ticket.status !== 'done') return false
  const acceptance = String(ticket.acceptance ?? '').trim()
  const mergedArtifacts = Array.isArray(artifacts) && artifacts.length > 0
    ? artifacts
    : (Array.isArray(ticket.artifacts) ? ticket.artifacts : [])

  if (!force) {
    if (SKIP_TITLE_PREFIX_RE.test(String(ticket.title ?? '').trim()) && acceptance === '' && mergedArtifacts.length === 0) {
      return false
    }
    if (String(ticket.goal ?? '').trim().length < MIN_GOAL_CHARS && acceptance === '') {
      return false
    }
  }

  const latestSteps = Number(assignments[0]?.stepCount ?? 0)
  return (
    acceptance !== ''
    || assignments.length >= 2
    || latestSteps >= 3
    || mergedArtifacts.length > 0
    || force
  )
}

function extractPitfalls(assignments = []) {
  const notes = []
  const seen = new Set()
  for (const item of assignments) {
    for (const raw of [item?.recoveryNote, item?.error]) {
      const clean = String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 240)
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      notes.push(clean)
    }
  }
  return notes.slice(0, 5)
}

function isLowSignalOnlyError({ ticket, assignments = [], reportSummary = '', artifacts = [] } = {}) {
  const acceptance = String(ticket?.acceptance ?? '').trim()
  const mergedArtifacts = Array.isArray(artifacts) && artifacts.length > 0
    ? artifacts
    : (Array.isArray(ticket?.artifacts) ? ticket.artifacts : [])
  if (acceptance !== '' || mergedArtifacts.length > 0) return false

  const summaryText = String(reportSummary || assignments[0]?.reportSummary || '').trim()
  const pitfalls = extractPitfalls(assignments)
  if (summaryText === '' && pitfalls.length > 0) return true
  return /^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|Traceback)\b/m.test(summaryText)
    && /\n\s+at\s+/.test(summaryText)
}

function inferDirection(ticket, assignments = []) {
  const haystack = `${ticket?.title ?? ''} ${ticket?.goal ?? ''} ${ticket?.acceptance ?? ''}`.toLowerCase()
  for (const item of assignments) {
    const ref = String(item?.triggerRef ?? '').toLowerCase()
    if (MODEL_DIRECTIONS.includes(ref)) return [ref]
  }
  if (/test|lint|build|fix|code|script|refactor|bug/.test(haystack)) return ['coding']
  if (/research|audit|inspect|review|investigate|调研|梳理/.test(haystack)) return ['research']
  if (/write|report|summary|doc|draft|周报|总结/.test(haystack)) return ['writing']
  return []
}

function extractTriggers(ticket, slug) {
  const tokens = new Set([slug])
  const raw = `${ticket?.title ?? ''} ${ticket?.goal ?? ''}`
  for (const match of raw.matchAll(/[a-zA-Z0-9_-]{4,24}/g)) {
    const tok = match[0].toLowerCase()
    if (tok !== 'ticket' && tok !== 'worker') tokens.add(tok)
    if (tokens.size >= 6) break
  }
  return [...tokens]
}

function normalizeTriggerSet(triggers = []) {
  return new Set(
    (Array.isArray(triggers) ? triggers : [])
      .map(item => String(item ?? '').trim().toLowerCase())
      .filter(Boolean),
  )
}

function computeDeclinedKey(slug, triggers = []) {
  const sortedTriggers = [...normalizeTriggerSet(triggers)].sort().slice(0, 4)
  return createHash('sha256')
    .update(`${String(slug ?? '').trim().toLowerCase()}\n${sortedTriggers.join(',')}`)
    .digest('hex')
    .slice(0, 16)
}

function mergeTermList(existing = [], incoming = [], maxItems = 24) {
  const merged = []
  const seen = new Set()
  for (const raw of [...existing, ...incoming]) {
    const clean = String(raw ?? '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(clean)
    if (merged.length >= maxItems) break
  }
  return merged
}

export function findMatchingUserSkill(draft, ctrlSkills) {
  if (!draft || typeof ctrlSkills?.listSkills !== 'function') return null
  const userSkills = ctrlSkills.listSkills().filter(item => item.source === 'user')
  if (userSkills.length === 0) return null

  const exact = userSkills.find(item => item.name === draft.name)
  if (exact) {
    const skill = ctrlSkills.getSkill?.(exact.name)
    if (skill && skill.source === 'user') {
      return { skill, matchReason: 'exact_slug', jaccard: 1 }
    }
  }

  const draftDirs = new Set((draft.directions ?? []).map(d => String(d).trim().toLowerCase()).filter(Boolean))
  const draftTriggers = normalizeTriggerSet(draft.triggers)
  if (draftDirs.size === 0 || draftTriggers.size < 2) return null

  let best = null
  for (const item of userSkills) {
    const itemDirs = Array.isArray(item.directions) ? item.directions.map(d => String(d).trim().toLowerCase()) : []
    if (!itemDirs.some(dir => draftDirs.has(dir))) continue

    const itemTriggers = normalizeTriggerSet(item.triggers)
    if (itemTriggers.size < 2) continue

    let intersection = 0
    for (const trig of draftTriggers) {
      if (itemTriggers.has(trig)) intersection += 1
    }
    if (intersection < 2) continue

    const union = draftTriggers.size + itemTriggers.size - intersection
    const jaccard = union > 0 ? intersection / union : 0
    if (jaccard < 0.5) continue

    if (!best || jaccard > best.jaccard || (jaccard === best.jaccard && item.name.localeCompare(best.item.name) < 0)) {
      best = { item, jaccard }
    }
  }

  if (!best) return null
  const skill = ctrlSkills.getSkill?.(best.item.name)
  if (!skill || skill.source !== 'user') return null
  return { skill, matchReason: 'direction_triggers', jaccard: best.jaccard }
}

function parseMarkdownSections(content) {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  const preamble = []
  const sections = []
  let current = null

  for (const line of lines) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(line)
    if (headingMatch) {
      if (current) sections.push(current)
      current = { heading: headingMatch[1].trim(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    } else {
      preamble.push(line)
    }
  }
  if (current) sections.push(current)
  return { preamble, sections }
}

function formatMarkdownSections(preamble, sections) {
  const blocks = []
  const cleanPreamble = preamble.join('\n').trimEnd()
  if (cleanPreamble !== '') blocks.push(cleanPreamble)
  for (const sec of sections) {
    const body = sec.lines.join('\n').trim()
    blocks.push(body !== '' ? `## ${sec.heading}\n${body}` : `## ${sec.heading}`)
  }
  return blocks.join('\n\n').trim()
}

function extractSectionItems(sections, heading) {
  const found = sections.find(sec => sec.heading.toLowerCase() === heading.toLowerCase())
  if (!found) return []
  return found.lines
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => (line.startsWith('- ') ? line.slice(2).trim() : line))
}

function normalizeSectionItemKey(text) {
  return String(text ?? '')
    .trim()
    .replace(/^[-*]\s+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function appendUniqueItemsToSection(sections, heading, newItems, placeholderToDrop = '') {
  if (newItems.length === 0) return []
  let target = sections.find(sec => sec.heading.toLowerCase() === heading.toLowerCase())
  if (!target) {
    target = { heading, lines: [] }
    sections.push(target)
  }

  if (placeholderToDrop) {
    const placeholderKey = normalizeSectionItemKey(placeholderToDrop)
    target.lines = target.lines.filter(line => normalizeSectionItemKey(line) !== placeholderKey)
  }

  const existingKeys = new Set(
    target.lines
      .map(line => normalizeSectionItemKey(line))
      .filter(Boolean),
  )

  const added = []
  for (const item of newItems) {
    const clean = String(item ?? '').trim()
    if (!clean) continue
    const key = normalizeSectionItemKey(clean)
    if (existingKeys.has(key)) continue
    existingKeys.add(key)
    target.lines.push(`- ${clean}`)
    added.push(clean)
  }
  return added
}

export function mergeSkillIncremental(existingSkill, draft) {
  const parsedExisting = parseMarkdownSections(existingSkill?.content ?? '')
  const parsedDraft = parseMarkdownSections(draft?.content ?? '')

  const draftPitfalls = extractSectionItems(parsedDraft.sections, 'Pitfalls & Recovery Notes')
    .filter(item => normalizeSectionItemKey(item) !== normalizeSectionItemKey(DEFAULT_PITFALL_PLACEHOLDER))
  const draftChecks = extractSectionItems(parsedDraft.sections, 'Deterministic Verification Checklist')
    .filter(item => normalizeSectionItemKey(item) !== normalizeSectionItemKey(DEFAULT_CHECKLIST_PLACEHOLDER))
  const draftDeliverables = extractSectionItems(parsedDraft.sections, 'Reference Deliverables')

  const addedPitfalls = appendUniqueItemsToSection(
    parsedExisting.sections,
    'Pitfalls & Recovery Notes',
    draftPitfalls,
    DEFAULT_PITFALL_PLACEHOLDER,
  )
  const addedChecks = appendUniqueItemsToSection(
    parsedExisting.sections,
    'Deterministic Verification Checklist',
    draftChecks,
    DEFAULT_CHECKLIST_PLACEHOLDER,
  )
  const addedDeliverables = appendUniqueItemsToSection(
    parsedExisting.sections,
    'Reference Deliverables',
    draftDeliverables,
  )

  const existingTriggers = Array.isArray(existingSkill?.triggers) ? existingSkill.triggers : []
  const mergedTriggers = mergeTermList(existingTriggers, draft?.triggers ?? [], MAX_TRIGGERS)
  const existingTriggerSet = normalizeTriggerSet(existingTriggers)
  const addedTriggers = mergedTriggers.filter(item => !existingTriggerSet.has(item.toLowerCase()))

  const mergedDirections = mergeTermList(existingSkill?.directions ?? [], draft?.directions ?? [], 6)
  const mergedTags = mergeTermList(existingSkill?.tags ?? [], draft?.tags ?? [], 20)

  const hasDelta = (
    addedPitfalls.length > 0
    || addedChecks.length > 0
    || addedDeliverables.length > 0
    || addedTriggers.length > 0
  )

  const deltaParts = []
  if (addedPitfalls.length > 0) deltaParts.push(`+${addedPitfalls.length} 踩坑备注`)
  if (addedChecks.length > 0) deltaParts.push(`+${addedChecks.length} 验收项`)
  if (addedDeliverables.length > 0) deltaParts.push(`+${addedDeliverables.length} 产出引用`)
  if (addedTriggers.length > 0) deltaParts.push(`+${addedTriggers.length} 触发词`)

  return {
    content: formatMarkdownSections(parsedExisting.preamble, parsedExisting.sections),
    triggers: mergedTriggers,
    directions: mergedDirections,
    tags: mergedTags,
    addedPitfalls,
    addedChecks,
    addedDeliverables,
    addedTriggers,
    hasDelta,
    deltaSummary: deltaParts.join('、'),
  }
}

export function pickUniqueSkillSlug(baseSlug, existingNames = []) {
  const taken = new Set(existingNames)
  const root = String(baseSlug || 'skill').slice(0, 64)
  if (!taken.has(root)) return root
  for (let i = 2; i < 100; i += 1) {
    const suffix = `-${i}`
    const candidate = `${root.slice(0, 64 - suffix.length)}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return `${root.slice(0, 55)}-${Date.now().toString(36).slice(-6)}`
}

export function buildSkillDraftFromTicket({
  ticket,
  assignment = null,
  assignments = [],
  reportSummary = '',
  checkSummary = '',
  artifacts = [],
} = {}) {
  const allAssignments = assignments.length > 0 ? assignments : (assignment ? [assignment] : [])
  const mergedArtifacts = Array.isArray(artifacts) && artifacts.length > 0
    ? artifacts
    : (Array.isArray(ticket?.artifacts) ? ticket.artifacts : [])
  const slug = slugifySkillName(ticket?.title ?? '', ticket?.id ?? '')
  const description = `Reusable playbook distilled from ${ticket?.title || ticket?.id}: ${String(ticket?.goal ?? '').replace(/\s+/g, ' ').trim()}`
    .slice(0, 280)
  const pitfalls = extractPitfalls(allAssignments)
  const summaryText = String(reportSummary || allAssignments[0]?.reportSummary || '').trim()
  const acceptanceText = String(ticket?.acceptance ?? '').trim()
  const mandateText = String(ticket?.mandate ?? '').trim()

  const body = [
    `# ${ticket?.title || slug}`,
    '',
    '## When to Use',
    String(ticket?.goal ?? '').trim(),
    '',
    '## Authorization & Boundaries',
    mandateText || 'Standard workspace boundaries.',
    '',
    '## Standard Procedure',
    summaryText ? `- Verified execution summary: ${summaryText}` : '- Follow the goal and verify outputs before calling `ticket_report(status="review")`.',
    ...(checkSummary ? [`- Automated verification output: ${String(checkSummary).trim().slice(0, 400)}`] : []),
    '',
    '## Pitfalls & Recovery Notes',
    ...(pitfalls.length > 0 ? pitfalls.map(note => `- ${note}`) : [`- ${DEFAULT_PITFALL_PLACEHOLDER}`]),
    '',
    '## Deterministic Verification Checklist',
    acceptanceText || `- ${DEFAULT_CHECKLIST_PLACEHOLDER}`,
    ...(mergedArtifacts.length > 0 ? ['', '## Reference Deliverables', ...mergedArtifacts.slice(0, 8).map(item => `- ${item}`)] : []),
  ].join('\n')

  return {
    name: slug,
    description,
    triggers: extractTriggers(ticket, slug),
    directions: inferDirection(ticket, allAssignments),
    tags: ['distilled', `ticket-${ticket?.id ?? 'unknown'}`],
    content: body,
    evidence: [
      `ticket:${ticket?.id ?? ''}`,
      ...mergedArtifacts.slice(0, 3),
    ].filter(Boolean),
  }
}

export function install(rt) {
  function getCooldownMs() {
    const configured = rt.config?.ctrl?.skillDistillationCooldownMs
    return Number.isFinite(configured) ? Math.max(0, configured) : DEFAULT_COOLDOWN_MS
  }

  function getDeclinedCooldownMs() {
    const configured = rt.config?.ctrl?.skillDistillationDeclinedCooldownMs
    return Number.isFinite(configured) ? Math.max(0, configured) : DEFAULT_DECLINED_COOLDOWN_MS
  }

  function loadMetaObject(key) {
    if (!rt.hasTicketStore?.()) return {}
    try {
      const saved = rt.openTicketStore().getMeta(key)
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
    } catch {
      return {}
    }
  }

  function markSeen(ticketId, cardId, now) {
    rt.openTicketStore().updateMeta(SEEN_META_KEY, (saved) => {
      const map = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {}
      map[ticketId] = { cardId, at: now }
      const entries = Object.entries(map).sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0))
      while (entries.length > MAX_SEEN) entries.shift()
      return Object.fromEntries(entries)
    }, now)
  }

  function markCooldown(bucketKey, cardId, now) {
    const cooldownMs = getCooldownMs()
    rt.openTicketStore().updateMeta(COOLDOWN_META_KEY, (saved) => {
      const map = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {}
      for (const [key, entry] of Object.entries(map)) {
        if (!entry || now - (entry.at ?? 0) >= cooldownMs) delete map[key]
      }
      map[bucketKey] = { cardId, at: now }
      const entries = Object.entries(map).sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0))
      while (entries.length > MAX_COOLDOWN) entries.shift()
      return Object.fromEntries(entries)
    }, now)
  }

  function recordDeclined(card, now = Date.now()) {
    if (!rt.hasTicketStore?.()) return
    const payload = card?.skillPayload
    if (!payload) return
    const slug = String(payload.name ?? '').trim()
    const declinedKey = computeDeclinedKey(slug, payload.triggers)
    const cooldownMs = getDeclinedCooldownMs()
    rt.openTicketStore().updateMeta(DECLINED_META_KEY, (saved) => {
      const map = saved && typeof saved === 'object' && !Array.isArray(saved) ? { ...saved } : {}
      for (const [key, entry] of Object.entries(map)) {
        if (!entry || now - (entry.at ?? 0) >= cooldownMs) delete map[key]
      }
      map[declinedKey] = { at: now, slug }
      const entries = Object.entries(map).sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0))
      while (entries.length > MAX_DECLINED) entries.shift()
      return Object.fromEntries(entries)
    }, now)
  }

  function checkDeclinedCooldown({ slug, triggers, now }) {
    const cooldownMs = getDeclinedCooldownMs()
    if (cooldownMs <= 0) return null
    const declinedMap = loadMetaObject(DECLINED_META_KEY)
    const declinedKey = computeDeclinedKey(slug, triggers)
    const direct = declinedMap[declinedKey]
    if (direct && now - (direct.at ?? 0) < cooldownMs) {
      return { retryAfterMs: cooldownMs - (now - direct.at) }
    }
    for (const entry of Object.values(declinedMap)) {
      if (entry?.slug === slug && now - (entry.at ?? 0) < cooldownMs) {
        return { retryAfterMs: cooldownMs - (now - entry.at) }
      }
    }
    return null
  }

  function distillCompletedTicket({
    ticket,
    assignment = null,
    reportSummary = '',
    checkSummary = '',
    artifacts = [],
    force = false,
    now = Date.now(),
  } = {}) {
    if (!ticket?.id || ticket.status !== 'done') return { distilled: false, reason: 'NOT_DONE' }
    if (rt.botOf?.(ticket.ownerBotId)?.private === true) {
      return { distilled: false, reason: 'PRIVATE_BOT' }
    }
    if (!force && rt.config?.ctrl?.skillDistillationEnabled === false) {
      return { distilled: false, reason: 'DISABLED' }
    }
    if (typeof rt.decisionCards?.createCard !== 'function') {
      return { distilled: false, reason: 'DECISION_CARDS_UNAVAILABLE' }
    }

    const seen = loadMetaObject(SEEN_META_KEY)
    if (!force && seen[ticket.id]) {
      return { distilled: false, reason: 'ALREADY_DISTILLED' }
    }

    const store = rt.openTicketStore()
    const assignments = store.listAssignments({ ticketId: ticket.id, limit: 10 })
    if (!shouldDistillTicket({ ticket, assignments, artifacts, force })) {
      return { distilled: false, reason: 'BELOW_THRESHOLD' }
    }

    if (!force) {
      if (isLowSignalOnlyError({ ticket, assignments, reportSummary, artifacts })) {
        return { distilled: false, reason: 'LOW_SIGNAL' }
      }
      const pitfallsText = extractPitfalls(assignments).join('\n')
      const combinedText = [
        ticket.title,
        ticket.goal,
        ticket.acceptance,
        reportSummary,
        checkSummary,
        pitfallsText,
      ].filter(Boolean).join('\n')
      if (containsSensitiveContent(combinedText)) {
        return { distilled: false, reason: 'LOW_SIGNAL_SECRET' }
      }
    }

    const draft = buildSkillDraftFromTicket({
      ticket,
      assignment: assignment ?? assignments[0] ?? null,
      assignments,
      reportSummary,
      checkSummary,
      artifacts,
    })

    const match = findMatchingUserSkill(draft, rt.ctrlSkills)
    const targetSlug = match ? match.skill.name : draft.name

    if (!force) {
      const declinedHit = checkDeclinedCooldown({ slug: targetSlug, triggers: draft.triggers, now })
      if (declinedHit) {
        return { distilled: false, reason: 'DECLINED_COOLDOWN', retryAfterMs: declinedHit.retryAfterMs }
      }
      const cooldownMs = getCooldownMs()
      if (cooldownMs > 0) {
        const bucketKey = `${ticket.ownerBotId || 'default'}:${draft.directions[0] || 'general'}`
        const cooldownMap = loadMetaObject(COOLDOWN_META_KEY)
        const last = cooldownMap[bucketKey]
        if (last && now - (last.at ?? 0) < cooldownMs) {
          return { distilled: false, reason: 'COOLDOWN', retryAfterMs: cooldownMs - (now - last.at) }
        }
      }
    }

    let cardPayload
    if (match) {
      const merged = mergeSkillIncremental(match.skill, draft)
      if (!force && !merged.hasDelta) {
        return { distilled: false, reason: 'ALREADY_COVERED' }
      }
      const existingNames = (rt.ctrlSkills?.listSkills?.() ?? []).map(item => item.name)
      const fallbackSlug = pickUniqueSkillSlug(draft.name, existingNames)
      const baseHash = hashSkillRaw(match.skill.raw ?? '')
      const matchDesc = match.matchReason === 'exact_slug' ? '同名命中' : '同方向高重合触发词'
      const deltaDesc = merged.deltaSummary || '更新元数据'
      cardPayload = {
        title: `[技能更新] ${match.skill.name} ← ${ticket.title}`,
        summary: `命中已有 Skill \`${match.skill.name}\`（${matchDesc}），可从完成工单 ${ticket.id} 增量追加（${deltaDesc}）。是否更新？`,
        recommendedOptionId: 'save_skill',
        options: [
          {
            id: 'save_skill',
            label: `更新已有 Skill (${match.skill.name})`,
            action: 'save_skill',
            detail: deltaDesc,
          },
          {
            id: 'save_skill_new',
            label: `另存为新 Skill (${fallbackSlug})`,
            action: 'save_skill_new',
            detail: draft.description,
          },
          {
            id: 'dismiss',
            label: '忽略归档',
            action: 'dismiss',
            detail: '',
          },
        ],
        skillPayload: {
          mode: 'update',
          baseHash,
          name: match.skill.name,
          description: match.skill.description,
          triggers: merged.triggers,
          directions: merged.directions,
          tags: merged.tags,
          content: merged.content,
          createFallback: {
            name: fallbackSlug,
            description: draft.description,
            triggers: draft.triggers,
            directions: draft.directions,
            tags: draft.tags,
            content: draft.content,
          },
        },
      }
    } else {
      cardPayload = {
        title: `[技能蒸馏] ${ticket.title}`,
        summary: `已从完成工单 ${ticket.id} 提炼可复用 SOP 草案 \`${draft.name}\`（含验收规则与踩坑备注），是否入库供后续 Worker 按需装配？`,
        recommendedOptionId: 'save_skill',
        options: [
          {
            id: 'save_skill',
            label: `入库为 Skill (${draft.name})`,
            action: 'save_skill',
            detail: draft.description,
          },
          {
            id: 'dismiss',
            label: '忽略归档',
            action: 'dismiss',
            detail: '',
          },
        ],
        skillPayload: {
          mode: 'create',
          name: draft.name,
          description: draft.description,
          triggers: draft.triggers,
          directions: draft.directions,
          tags: draft.tags,
          content: draft.content,
        },
      }
    }

    const card = rt.decisionCards.createCard({
      ticketId: ticket.id,
      ownerBotId: ticket.ownerBotId ?? '',
      title: cardPayload.title,
      summary: cardPayload.summary,
      recommendedOptionId: cardPayload.recommendedOptionId,
      options: cardPayload.options,
      evidence: draft.evidence,
      eventSource: 'skill-distiller',
      artifacts: Array.isArray(artifacts) ? artifacts : [],
      skillPayload: cardPayload.skillPayload,
    })

    if (!card) return { distilled: false, reason: 'CARD_CREATE_FAILED' }
    markSeen(ticket.id, card.id, now)
    markCooldown(`${ticket.ownerBotId || 'default'}:${draft.directions[0] || 'general'}`, card.id, now)
    return { distilled: true, card, draft, mode: cardPayload.skillPayload.mode }
  }

  rt.skillDistiller = {
    distillCompletedTicket,
    buildSkillDraftFromTicket,
    shouldDistillTicket,
    recordDeclined,
    findMatchingUserSkill,
    mergeSkillIncremental,
  }
}
