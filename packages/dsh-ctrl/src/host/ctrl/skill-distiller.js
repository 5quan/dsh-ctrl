// Terminal Ticket skill distillation (#34):
// - Deterministically distills non-trivial `done` Tickets into structured
//   SKILL.md drafts and submits a One-Click Decision Card (`save_skill`).
// - Preserves tickets.sqlite lazy creation and deduplicates per ticket id.
import { createHash } from 'node:crypto'
import { normalizeSkillSlug } from './skills.js'
import { MODEL_DIRECTIONS } from './model-routing.js'

const SEEN_META_KEY = 'skill-distiller:seen'
const MAX_SEEN = 200
const MIN_GOAL_CHARS = 20

const SKIP_TITLE_PREFIX_RE = /^\[(?:预调研|定时流)\]/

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
    ...(pitfalls.length > 0 ? pitfalls.map(note => `- ${note}`) : ['- No prior rejections or recovery incidents recorded.']),
    '',
    '## Deterministic Verification Checklist',
    acceptanceText || '- Verify deliverable files and run relevant test/lint commands before completion.',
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
  function loadSeenMap() {
    if (!rt.hasTicketStore?.()) return {}
    try {
      const saved = rt.openTicketStore().getMeta(SEEN_META_KEY)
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

  function distillCompletedTicket({
    ticket,
    assignment = null,
    reportSummary = '',
    checkSummary = '',
    artifacts = [],
    force = false,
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

    const seen = loadSeenMap()
    if (!force && seen[ticket.id]) {
      return { distilled: false, reason: 'ALREADY_DISTILLED' }
    }

    const store = rt.openTicketStore()
    const assignments = store.listAssignments({ ticketId: ticket.id, limit: 10 })
    if (!shouldDistillTicket({ ticket, assignments, artifacts, force })) {
      return { distilled: false, reason: 'BELOW_THRESHOLD' }
    }

    const draft = buildSkillDraftFromTicket({
      ticket,
      assignment: assignment ?? assignments[0] ?? null,
      assignments,
      reportSummary,
      checkSummary,
      artifacts,
    })

    const card = rt.decisionCards.createCard({
      ticketId: ticket.id,
      ownerBotId: ticket.ownerBotId ?? '',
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
      evidence: draft.evidence,
      eventSource: 'skill-distiller',
      artifacts: Array.isArray(artifacts) ? artifacts : [],
      skillPayload: {
        name: draft.name,
        description: draft.description,
        triggers: draft.triggers,
        directions: draft.directions,
        tags: draft.tags,
        content: draft.content,
      },
    })

    if (!card) return { distilled: false, reason: 'CARD_CREATE_FAILED' }
    markSeen(ticket.id, card.id, Date.now())
    return { distilled: true, card, draft }
  }

  rt.skillDistiller = {
    distillCompletedTicket,
    buildSkillDraftFromTicket,
    shouldDistillTicket,
  }
}
