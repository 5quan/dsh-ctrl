// Speculative Pre-Work decision cards store, parser, and one-click resolver (#33):
// - Turns read_only research Worker outputs into structured decision cards
//   with clickable options (draft_reply, create_ticket, dismiss).
// - Preserves tickets.sqlite lazy-creation invariant on read paths.
import { randomUUID } from 'node:crypto'
import { hashSkillRaw, pickUniqueSkillSlug } from './skill-distiller.js'
import { TERMINAL_TICKET_STATUSES } from './tickets.js'

const META_KEY = 'decision-cards:list'
const MAX_CARDS = 80
const MAX_SUMMARY = 600
const VALID_ACTIONS = new Set(['draft_reply', 'create_ticket', 'save_skill', 'save_skill_new', 'dismiss'])

function stripJsonFence(rawText) {
  return String(rawText ?? '').replace(/```(?:json)?[\s\S]*?```/gi, '').trim()
}

function tryParseJsonPayload(rawText) {
  const text = String(rawText ?? '').trim()
  if (!text) return null
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const candidate = fenced ? fenced[1].trim() : text
  if (!candidate.startsWith('{')) return null
  try {
    const parsed = JSON.parse(candidate)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function defaultOptions(summary, ticket) {
  return [
    {
      id: 'draft_reply',
      label: '按建议起草回复',
      action: 'draft_reply',
      detail: summary,
    },
    {
      id: 'create_ticket',
      label: '转为正式执行工单',
      action: 'create_ticket',
      detail: ticket?.goal || summary,
    },
    {
      id: 'dismiss',
      label: '忽略归档',
      action: 'dismiss',
      detail: '',
    },
  ]
}

function normalizeOptions(rawOptions, fallbackSummary, ticket) {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    return defaultOptions(fallbackSummary, ticket)
  }
  const out = []
  const seen = new Set()
  for (let i = 0; i < rawOptions.length && out.length < 4; i += 1) {
    const opt = rawOptions[i]
    if (!opt || typeof opt !== 'object') continue
    const label = String(opt.label ?? opt.title ?? '').trim().slice(0, 60)
    if (!label) continue
    const rawId = String(opt.id ?? `opt_${i + 1}`).trim() || `opt_${i + 1}`
    if (seen.has(rawId)) continue
    seen.add(rawId)
    const rawAction = String(opt.action ?? '').trim().toLowerCase()
    const action = VALID_ACTIONS.has(rawAction) ? rawAction : 'draft_reply'
    out.push({
      id: rawId,
      label,
      action,
      detail: String(opt.detail ?? opt.plan ?? '').trim().slice(0, 400),
    })
  }
  return out.length > 0 ? out : defaultOptions(fallbackSummary, ticket)
}

export function parseDecisionCardFromReport(report, ticket, eventMeta = {}) {
  const rawSummary = String(report?.summary ?? '').trim()
  const parsed = tryParseJsonPayload(rawSummary)
  const stripped = stripJsonFence(rawSummary)

  const title = String(parsed?.title || ticket?.title || '预调研决策').replace(/^\[预调研\]\s*/i, '').trim().slice(0, 120)
  const summary = String(parsed?.summary || stripped || rawSummary || ticket?.goal || '已完成预调研分析，请拍板。')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SUMMARY)
  const options = normalizeOptions(parsed?.options, summary, ticket)
  const recommendedOptionId = typeof parsed?.recommendedOptionId === 'string' && options.some(o => o.id === parsed.recommendedOptionId)
    ? parsed.recommendedOptionId
    : options[0].id
  const evidence = Array.isArray(parsed?.evidence)
    ? parsed.evidence.map(item => String(item ?? '').trim()).filter(Boolean).slice(0, 5)
    : []

  return {
    title,
    summary,
    options,
    recommendedOptionId,
    evidence,
    eventSource: String(eventMeta.eventSource ?? parsed?.eventSource ?? 'event'),
    sender: String(eventMeta.eventSender ?? ''),
    subject: String(eventMeta.eventSubject ?? ''),
    artifacts: Array.isArray(report?.artifacts) ? [...report.artifacts] : [],
  }
}

function normalizeCards(saved) {
  return Array.isArray(saved) ? saved.filter(c => c && typeof c === 'object' && c.id).map(c => ({ ...c })) : []
}

function trimCards(cards) {
  const pending = cards.filter(c => c.status === 'pending')
  const settled = cards
    .filter(c => c.status !== 'pending')
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_CARDS)
  return [...pending, ...settled]
}

export function install(rt) {
  let cachedStore = null
  let cachedMetaVersion = ''
  let cachedCards = null

  function loadCards() {
    if (!rt.hasTicketStore?.()) return []
    try {
      const store = rt.openTicketStore()
      const version = store.getMetaVersion?.() ?? ''
      if (cachedStore === store && version && cachedMetaVersion === version && cachedCards !== null) {
        return cachedCards
      }
      const cards = normalizeCards(store.getMeta(META_KEY))
      cachedStore = store
      cachedMetaVersion = store.getMetaVersion?.() ?? version
      cachedCards = cards
      return cards
    } catch {
      return []
    }
  }

  function list({ status = 'pending', limit = 30 } = {}) {
    const cards = loadCards()
    const filtered = status ? cards.filter(c => c.status === status) : cards
    return filtered
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, limit)
      .map(card => ({ ...card }))
  }

  function get(id) {
    if (!id) return undefined
    const found = loadCards().find(c => c.id === id)
    return found ? { ...found } : undefined
  }

  function createCard({
    ticketId = '',
    ownerBotId = '',
    title,
    summary,
    options,
    recommendedOptionId,
    evidence = [],
    eventSource = 'ctrl',
    sender = '',
    subject = '',
    artifacts = [],
    skillPayload = null,
  } = {}) {
    const cleanTitle = String(title ?? '').trim().slice(0, 120)
    const cleanSummary = String(summary ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_SUMMARY)
    if (!cleanTitle || !cleanSummary) return null

    const normOptions = normalizeOptions(options, cleanSummary, { goal: cleanSummary })
    const recId = typeof recommendedOptionId === 'string' && normOptions.some(o => o.id === recommendedOptionId)
      ? recommendedOptionId
      : normOptions[0].id
    const fields = {
      title: cleanTitle,
      summary: cleanSummary,
      options: normOptions,
      recommendedOptionId: recId,
      evidence: Array.isArray(evidence) ? evidence.map(item => String(item ?? '').trim()).filter(Boolean).slice(0, 5) : [],
      eventSource: String(eventSource || 'ctrl'),
      sender: String(sender || ''),
      subject: String(subject || ''),
      artifacts: Array.isArray(artifacts) ? [...artifacts] : [],
      ...(skillPayload ? { skillPayload } : {}),
    }

    const now = Date.now()
    let savedCard = null
    rt.openTicketStore().updateMeta(META_KEY, (saved) => {
      const cards = normalizeCards(saved)
      const existing = ticketId
        ? cards.find(c => c.ticketId === ticketId && c.eventSource === fields.eventSource && c.status === 'pending')
        : undefined
      if (existing) {
        Object.assign(existing, fields, { updatedAt: now })
        savedCard = { ...existing }
        return trimCards(cards)
      }
      const card = {
        id: `dc-${randomUUID().slice(0, 8)}`,
        ticketId,
        ownerBotId,
        ...fields,
        status: 'pending',
        resolution: null,
        createdAt: now,
        updatedAt: now,
      }
      cards.push(card)
      savedCard = { ...card }
      return trimCards(cards)
    }, now)
    return savedCard
  }

  function createFromReport({ ticket, report, eventMeta = {} } = {}) {
    if (!ticket?.id) return null
    const parsed = parseDecisionCardFromReport(report, ticket, eventMeta)
    return createCard({
      ticketId: ticket.id,
      ownerBotId: ticket.ownerBotId ?? '',
      ...parsed,
    })
  }

  async function resolve({ id, optionId } = {}) {
    const initial = get(id)
    if (!initial) {
      throw Object.assign(new Error(`Decision card "${id}" not found.`), { code: 'bot/not-found' })
    }
    if (initial.status !== 'pending') {
      return { ok: true, alreadyResolved: true, card: { ...initial } }
    }

    const chosen = initial.options.find(o => o.id === optionId) ?? initial.options[0]
    const now = Date.now()
    const store = rt.openTicketStore()

    if (chosen.action === 'save_skill' || chosen.action === 'save_skill_new') {
      if (!initial.skillPayload || typeof rt.ctrlSkills?.saveUserSkill !== 'function') {
        throw Object.assign(new Error('Skill distillation payload or ctrlSkills service unavailable.'), { code: 'bot/invalid' })
      }
      let saved
      let resolvedMode = initial.skillPayload.mode ?? 'create'
      if (chosen.action === 'save_skill_new') {
        const fallback = initial.skillPayload.createFallback ?? initial.skillPayload
        const existingNames = (rt.ctrlSkills.listSkills?.() ?? []).map(item => item.name)
        const uniqueSlug = pickUniqueSkillSlug(fallback.name, existingNames)
        resolvedMode = 'create'
        saved = rt.ctrlSkills.saveUserSkill({ ...fallback, name: uniqueSlug, overwrite: false })
      } else if (initial.skillPayload.mode === 'update') {
        const existing = rt.ctrlSkills.getSkill?.(initial.skillPayload.name)
        if (!existing || existing.source !== 'user') {
          throw Object.assign(new Error(`User skill "${initial.skillPayload.name}" no longer exists for update.`), { code: 'bot/conflict' })
        }
        if (initial.skillPayload.baseHash && hashSkillRaw(existing.raw ?? '') !== initial.skillPayload.baseHash) {
          throw Object.assign(new Error(`Skill "${initial.skillPayload.name}" changed since this distillation card was proposed.`), { code: 'bot/conflict' })
        }
        saved = rt.ctrlSkills.saveUserSkill({
          name: initial.skillPayload.name,
          description: initial.skillPayload.description,
          triggers: initial.skillPayload.triggers,
          directions: initial.skillPayload.directions,
          tags: initial.skillPayload.tags,
          content: initial.skillPayload.content,
          overwrite: true,
        })
      } else {
        saved = rt.ctrlSkills.saveUserSkill({ ...initial.skillPayload, overwrite: true })
      }
      if (!saved?.ok) {
        throw Object.assign(new Error(`Could not save skill: ${saved?.reason ?? 'unknown error'}`), { code: 'bot/invalid' })
      }
      let result = null
      store.updateMeta(META_KEY, (metaVal) => {
        const cards = normalizeCards(metaVal)
        const card = cards.find(c => c.id === id)
        if (!card) {
          throw Object.assign(new Error(`Decision card "${id}" not found.`), { code: 'bot/not-found' })
        }
        if (card.status !== 'pending') {
          result = { ok: true, alreadyResolved: true, card: { ...card } }
          return undefined
        }
        card.status = 'resolved'
        card.resolution = {
          optionId: chosen.id,
          action: chosen.action,
          mode: resolvedMode,
          skillName: saved.slug,
          skillPath: saved.path,
          at: now,
        }
        card.updatedAt = now
        result = { ok: true, action: chosen.action, mode: resolvedMode, skill: saved, card: { ...card } }
        return trimCards(cards)
      }, now)
      return result
    }

    let createdTicket = null
    let targetBotId = (initial.ownerBotId && rt.botOf?.(initial.ownerBotId) ? initial.ownerBotId : undefined)
      ?? rt.state?.mainBotIds?.[0]
    let result = null

    store.updateMeta(META_KEY, (metaVal) => {
      const cards = normalizeCards(metaVal)
      const card = cards.find(c => c.id === id)
      if (!card) {
        throw Object.assign(new Error(`Decision card "${id}" not found.`), { code: 'bot/not-found' })
      }
      if (card.status !== 'pending') {
        result = { ok: true, alreadyResolved: true, card: { ...card } }
        return undefined
      }

      const researchTicket = card.ticketId ? store.get(card.ticketId) : undefined
      if (researchTicket && !TERMINAL_TICKET_STATUSES.has(researchTicket.status)) {
        try {
          store.update(researchTicket.id, {
            status: 'done',
            waitingOn: '',
            nextStep: '',
            blockers: '',
          })
        } catch {}
      }

      if (chosen.action === 'dismiss') {
        card.status = 'dismissed'
        card.resolution = { optionId: chosen.id, action: 'dismiss', at: now }
        card.updatedAt = now
        result = { ok: true, action: 'dismiss', card: { ...card } }
        return trimCards(cards)
      }

      targetBotId = (card.ownerBotId && rt.botOf?.(card.ownerBotId) ? card.ownerBotId : undefined)
        ?? rt.state?.mainBotIds?.[0]
      if (chosen.action === 'create_ticket' && targetBotId) {
        createdTicket = store.create({
          title: card.title,
          goal: chosen.detail || card.summary,
          ownerBotId: targetBotId,
          createdByBotId: targetBotId,
          status: 'open',
          nextStep: `基于预调研决策卡 ${card.id} 执行：${chosen.label}`,
          artifacts: card.artifacts,
        })
      }

      card.status = 'resolved'
      card.resolution = {
        optionId: chosen.id,
        action: chosen.action,
        ...(createdTicket ? { createdTicketId: createdTicket.id } : {}),
        at: now,
      }
      card.updatedAt = now
      result = {
        ok: true,
        action: chosen.action,
        card: { ...card },
        ...(createdTicket ? { createdTicket } : {}),
      }
      return trimCards(cards)
    }, now)

    if (result?.alreadyResolved) {
      return result
    }
    if (chosen.action === 'dismiss') {
      if (result?.card?.eventSource === 'skill-distiller') {
        try {
          rt.skillDistiller?.recordDeclined?.(result.card, now)
        } catch (error) {
          rt.warn?.('ds-bot: recording declined skill failed: %s', error?.message ?? error)
        }
      }
      return result
    }

    const resolvedCard = result.card
    if (targetBotId && typeof rt.deliver === 'function' && rt.botOf?.(targetBotId)) {
      const promptLines = [
        `用户已在决策卡 [${resolvedCard.id}] 拍板：**${chosen.label}**（${resolvedCard.title}）`,
        `预调研摘要：${resolvedCard.summary}`,
        ...(chosen.detail ? [`执行方案细节：${chosen.detail}`] : []),
        ...(createdTicket ? [`已自动生成跟进工单：${createdTicket.id}`] : []),
        ...(resolvedCard.evidence?.length > 0 ? [`相关依据：${resolvedCard.evidence.join('；')}`] : []),
        chosen.action === 'draft_reply'
          ? '请直接据此为用户起草回复草稿或给出可直接发送的版本，等待最终确认后发送。'
          : `请按上述方案推进工单 ${createdTicket?.id ?? ''} 并向用户简明汇报。`,
      ]
      try {
        await rt.deliver({
          toId: targetBotId,
          fromName: 'Decision Card',
          role: 'decision_card',
          text: promptLines.join('\n\n'),
          recordExchange: false,
        })
      } catch (error) {
        rt.warn?.('ds-bot: delivering decision card resolution %s failed: %s', resolvedCard.id, error?.message ?? error)
      }
    }

    return result
  }

  rt.decisionCards = {
    list,
    get,
    createCard,
    createFromReport,
    resolve,
  }
}
