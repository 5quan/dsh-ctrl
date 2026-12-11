import {
  createCardStore,
  findBestTriggerMatch,
  parseSectionedCard,
  validateCardWrite,
} from './card-store.js'
import { formatProfileMeta } from './profile.js'
import {
  atomicWriteFile,
  extractExtraCardLines,
  mergeUniqueTerms,
  searchCardRecords,
} from './util.js'

export const ENTITIES_DIR = 'entities'

export function parseEntityMarkdown(raw, slug) {
  let type = 'general'
  let aliases = []
  let status = 'active'
  const facts = []

  const parsed = parseSectionedCard(raw, slug, {
    sectionHeading: '事实记录',
    onHeaderLine(line) {
      const typeMatch = /^[-*]\s*type:\s*(.+?)\s*$/i.exec(line)
      if (typeMatch) {
        type = typeMatch[1].trim() || 'general'
        return
      }
      const statusMatch = /^[-*]\s*status:\s*(.+?)\s*$/i.exec(line)
      if (statusMatch) {
        status = statusMatch[1].trim().toLowerCase() === 'archived' ? 'archived' : 'active'
        return
      }
      const aliasMatch = /^[-*]\s*aliases:\s*(.+?)\s*$/i.exec(line)
      if (aliasMatch) {
        aliases = aliasMatch[1].split(/[,，]/).map(item => item.trim()).filter(Boolean)
      }
    },
    onBullet({ content, meta, rawLine }) {
      facts.push({
        id: meta.id,
        content,
        added: meta.added,
        source: meta.source,
        supersedes: meta.supersedes,
        pinned: meta.pinned === true,
        meta,
        rawLine,
      })
    },
  })

  return {
    slug,
    name: parsed.name,
    type,
    status,
    aliases: [...new Set(aliases)],
    facts,
    raw: parsed.raw,
  }
}

export function serializeEntityMarkdown(entity) {
  const status = entity.status === 'archived' ? 'archived' : 'active'
  const lines = [
    `# ${entity.name}`,
    '',
    `- type: ${entity.type || 'general'}`,
    `- status: ${status}`,
    `- aliases: ${(entity.aliases ?? []).join(', ')}`,
    '',
    '## 事实记录',
  ]
  for (const fact of entity.facts ?? []) {
    if (fact.rawOnly) {
      lines.push(fact.rawLine)
      continue
    }
    const metaText = formatProfileMeta({
      id: fact.id,
      added: fact.added,
      source: fact.source,
      supersedes: fact.supersedes,
      pinned: fact.pinned === true,
    })
    lines.push(`- ${String(fact.content).trim()}${metaText}`)
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

const entityStore = createCardStore({
  dirName: ENTITIES_DIR,
  slugPrefix: 'ent',
  parseMarkdown: parseEntityMarkdown,
  indexExtra(extraIndexes, entity) {
    let aliasMap = extraIndexes.get('alias')
    if (!aliasMap) {
      aliasMap = new Map()
      extraIndexes.set('alias', aliasMap)
    }
    for (const alias of entity.aliases) {
      const lowerAlias = alias.toLowerCase()
      if (!aliasMap.has(lowerAlias)) aliasMap.set(lowerAlias, entity.slug)
    }
  },
  findExtraCandidateSlug(extraIndexes, lower) {
    return extraIndexes.get('alias')?.get(lower)
  },
  matchesQuery(ent, lower, targetSlug) {
    return (
      ent.slug.toLowerCase() === lower
      || ent.slug === targetSlug
      || ent.name.toLowerCase() === lower
      || ent.aliases.some(alias => alias.toLowerCase() === lower)
    )
  },
  buildActiveRecord(entity) {
    return {
      card: entity,
      triggers: [entity.name, ...entity.aliases],
    }
  },
})

export const entitiesDir = home => entityStore.dirOf(home)
export const entitySlug = name => entityStore.slugOf(name)
export const entityPath = (home, slug) => entityStore.pathOf(home, slug)
export const invalidateEntityCache = (home, slug) => entityStore.invalidateCache(home, slug)
export const getEntityCacheGeneration = home => entityStore.getCacheGeneration(home)
export const watchEntitiesDir = home => entityStore.watchDir(home)
export const listEntities = (home, opts) => entityStore.listCards(home, opts)
export const readEntity = (home, nameOrSlug) => entityStore.readCard(home, nameOrSlug)
export const deleteEntity = (home, nameOrSlug, { force = false } = {}) => entityStore.deleteCard(home, nameOrSlug, { itemField: 'facts', force })

function nextFactId(facts) {
  let maxNum = 0
  for (const fact of facts) {
    const m = /^ent_(\d+)$/.exec(fact.id ?? '')
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  return `ent_${String(maxNum + 1).padStart(2, '0')}`
}

export async function upsertEntity(home, options) {
  const op = options?.op ?? 'add'
  const check = validateCardWrite({
    name: options?.name,
    content: options?.content,
    op,
    blockPromptInjection: options?.blockPromptInjection !== false,
  })
  if (!check.ok) return check

  const { rawName, rawContent } = check
  const existing = readEntity(home, rawName)
  const slug = existing?.slug ?? entitySlug(rawName)
  const entity = existing
    ? { ...existing, facts: [...existing.facts], aliases: [...existing.aliases] }
    : { slug, name: rawName, type: 'general', status: 'active', aliases: [], facts: [] }

  if (typeof options.type === 'string' && options.type.trim() !== '') {
    entity.type = options.type.trim()
  }
  if (options.status === 'active' || options.status === 'archived') {
    entity.status = options.status
  }
  if (Array.isArray(options.aliases)) {
    entity.aliases = mergeUniqueTerms(entity.aliases, options.aliases)
  }

  let factId

  if (op === 'add') {
    if (rawContent !== '') {
      factId = options.id || nextFactId(entity.facts)
      entity.facts.push({
        id: factId,
        content: rawContent,
        added: options.added || '',
        source: options.source || 'manual',
        supersedes: options.supersedes || options.supersedesId || undefined,
        pinned: options.pinned === true,
      })
    }
  } else if (op === 'replace' || op === 'retire') {
    const targetId = options.targetId || options.supersedesId
    const idx = entity.facts.findIndex(f => f.id === targetId)
    if (idx === -1) {
      return { ok: false, reason: 'TARGET_NOT_FOUND', targetId }
    }
    const target = entity.facts[idx]
    if (target.pinned && !options.allowPinned) {
      return { ok: false, reason: 'PINNED_PROTECTED', targetId }
    }
    if (op === 'retire') {
      entity.facts.splice(idx, 1)
      factId = targetId
    } else {
      if (rawContent === '') return { ok: false, reason: 'CONTENT_REQUIRED' }
      factId = options.id || nextFactId(entity.facts)
      entity.facts[idx] = {
        id: factId,
        content: rawContent,
        added: options.added || target.added || '',
        source: options.source || target.source || 'manual',
        supersedes: target.id,
        pinned: options.pinned === true || target.pinned,
      }
    }
  } else {
    return { ok: false, reason: `UNSUPPORTED_OP:${op}` }
  }

  const markdown = serializeEntityMarkdown(entity)
  await atomicWriteFile(entityPath(home, slug), markdown)
  const saved = parseEntityMarkdown(markdown, slug)
  entityStore.writeThrough(home, slug, saved)
  return { ok: true, slug, factId, entity: saved }
}

export function matchEntitiesInText(home, text) {
  const input = String(text ?? '')
  if (input.trim() === '') return []
  const lowerText = input.toLowerCase()
  const matched = []

  for (const { card: entity, triggers } of entityStore.listActiveRecords(home)) {
    const { bestIndex, bestTrigger } = findBestTriggerMatch(triggers, input, lowerText)
    if (bestIndex !== -1) {
      matched.push({ entity, matchedTrigger: bestTrigger, matchIndex: bestIndex })
    }
  }
  return matched.sort((a, b) => a.matchIndex - b.matchIndex || a.entity.slug.localeCompare(b.entity.slug))
}

export function formatEntityCardForPrompt(entity) {
  const aliasNote = entity.aliases.length > 0 ? `；别名：${entity.aliases.join(', ')}` : ''
  const header = `### 实体：${entity.name}（${entity.type}${aliasNote}）`
  const body = entity.facts.length > 0
    ? entity.facts.map(f => `- ${f.content}${f.source ? `（来源: ${f.source}）` : ''}`)
    : ['- （暂无详细事实记录）']
  return [header, ...body].join('\n')
}

export async function redactEntitiesForForget(home, { anchors = [], keyword, todayDate } = {}) {
  const res = await entityStore.redactForForget(home, {
    itemField: 'facts',
    canSkipPinned: false,
    serialize: serializeEntityMarkdown,
    anchors,
    keyword,
    todayDate,
  })
  return { updatedEntities: res.updatedSlugs }
}

export function searchEntities(home, { query = '', limit = 10 } = {}) {
  return searchCardRecords(listEntities(home), {
    query,
    limit,
    buildHeaderLower: entity => [entity.name, entity.slug, entity.type, ...entity.aliases].filter(Boolean).join(' ').toLowerCase(),
    buildBodyItems: entity => [
      ...entity.facts.map(fact => ({
        content: fact.content,
        entryId: fact.id || null,
        source: fact.source || '',
        added: fact.added || '',
      })),
      ...extractExtraCardLines(entity.raw, '事实记录', /^[-*]\s*(?:type|status|aliases):/i).map(line => ({
        content: line,
      })),
    ],
    formatFallbackSummary: (entity) => {
      const aliasPart = entity.aliases.length > 0 ? `; aliases: ${entity.aliases.join(', ')}` : ''
      const preview = entity.facts[0]?.content ? ` — ${entity.facts[0].content}` : ''
      return `(${entity.type}${aliasPart})${preview}`
    },
    toHit: (entity, score) => ({
      kind: 'entity',
      slug: entity.slug,
      name: entity.name,
      type: entity.type,
      ...score,
    }),
  })
}
