import {
  createCardStore,
  findBestTriggerMatch,
  parseSectionedCard,
  validateCardWrite,
} from './card-store.js'
import { computeContentHash } from './guard.js'
import { formatProfileMeta } from './profile.js'
import {
  atomicWriteFile,
  extractExtraCardLines,
  mergeUniqueTerms,
  searchCardRecords,
} from './util.js'

export const LESSONS_DIR = 'lessons'

function splitTermList(raw) {
  return mergeUniqueTerms([], String(raw ?? '').split(/[,，]/))
}

export function parseLessonMarkdown(raw, slug) {
  let status = 'active'
  let tags = []
  let triggers = []
  const entries = []

  const parsed = parseSectionedCard(raw, slug, {
    sectionHeading: '避坑条目',
    onHeaderLine(line) {
      const statusMatch = /^[-*]\s*status:\s*(.+?)\s*$/i.exec(line)
      if (statusMatch) {
        status = statusMatch[1].trim().toLowerCase() === 'archived' ? 'archived' : 'active'
        return
      }
      const tagsMatch = /^[-*]\s*tags:\s*(.+?)\s*$/i.exec(line)
      if (tagsMatch) {
        tags = splitTermList(tagsMatch[1])
        return
      }
      const triggersMatch = /^[-*]\s*triggers:\s*(.+?)\s*$/i.exec(line)
      if (triggersMatch) {
        triggers = splitTermList(triggersMatch[1])
      }
    },
    onBullet({ content, meta, rawLine }) {
      entries.push({
        id: meta.id,
        content,
        added: meta.added,
        source: meta.source,
        supersedes: meta.supersedes,
        expires: meta.expires,
        pinned: meta.pinned === true,
        meta,
        rawLine,
      })
    },
  })

  return {
    slug,
    name: parsed.name,
    status,
    tags,
    triggers,
    entries,
    raw: parsed.raw,
  }
}

export function serializeLessonMarkdown(lesson) {
  const status = lesson.status === 'archived' ? 'archived' : 'active'
  const lines = [
    `# ${lesson.name}`,
    '',
    `- status: ${status}`,
    `- tags: ${(lesson.tags ?? []).join(', ')}`,
    `- triggers: ${(lesson.triggers ?? []).join(', ')}`,
    '',
    '## 避坑条目',
  ]
  for (const entry of lesson.entries ?? []) {
    if (entry.rawOnly) {
      lines.push(entry.rawLine)
      continue
    }
    const metaText = formatProfileMeta({
      id: entry.id,
      added: entry.added,
      source: entry.source,
      supersedes: entry.supersedes,
      expires: entry.expires,
      pinned: entry.pinned === true,
    })
    lines.push(`- ${String(entry.content).trim()}${metaText}`)
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

const lessonStore = createCardStore({
  dirName: LESSONS_DIR,
  slugPrefix: 'les',
  parseMarkdown: parseLessonMarkdown,
  matchesQuery(lesson, lower, targetSlug) {
    return (
      lesson.slug.toLowerCase() === lower
      || lesson.slug === targetSlug
      || lesson.name.toLowerCase() === lower
    )
  },
  buildActiveRecord(lesson) {
    return {
      card: lesson,
      triggers: mergeUniqueTerms([lesson.name], [...lesson.triggers, ...lesson.tags]),
      lowerTagMap: new Map(lesson.tags.map(tag => [tag.toLowerCase(), tag])),
    }
  },
})

export const lessonsDir = home => lessonStore.dirOf(home)
export const lessonSlug = name => lessonStore.slugOf(name)
export const lessonPath = (home, slug) => lessonStore.pathOf(home, slug)
export const invalidateLessonCache = (home, slug) => lessonStore.invalidateCache(home, slug)
export const getLessonCacheGeneration = home => lessonStore.getCacheGeneration(home)
export const watchLessonsDir = home => lessonStore.watchDir(home)
export const listLessons = (home, opts) => lessonStore.listCards(home, opts)
export const readLesson = (home, nameOrSlug) => lessonStore.readCard(home, nameOrSlug)
export const deleteLesson = (home, nameOrSlug, { force = false } = {}) => lessonStore.deleteCard(home, nameOrSlug, { itemField: 'entries', force })

function nextLessonEntryId(entries) {
  let maxNum = 0
  for (const entry of entries) {
    const m = /^les_(\d+)$/.exec(entry.id ?? '')
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  return `les_${String(maxNum + 1).padStart(2, '0')}`
}

function normalizeExpires(rawExpires, fallback) {
  if (rawExpires === undefined) return fallback
  const clean = typeof rawExpires === 'string' ? rawExpires.trim() : ''
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : undefined
}

export async function upsertLesson(home, options) {
  const op = options?.op ?? 'add'
  const check = validateCardWrite({
    name: options?.name,
    content: options?.content,
    op,
    blockPromptInjection: options?.blockPromptInjection !== false,
  })
  if (!check.ok) return check

  const { rawName, rawContent } = check
  const existing = readLesson(home, rawName)
  const slug = existing?.slug ?? lessonSlug(rawName)
  const lesson = existing
    ? {
      ...existing,
      tags: [...existing.tags],
      triggers: [...existing.triggers],
      entries: [...existing.entries],
    }
    : { slug, name: rawName, status: 'active', tags: [], triggers: [], entries: [] }

  if (options?.status === 'active' || options?.status === 'archived') {
    lesson.status = options.status
  }
  if (Array.isArray(options?.tags)) {
    lesson.tags = mergeUniqueTerms(lesson.tags, options.tags)
  }
  if (Array.isArray(options?.triggers)) {
    lesson.triggers = mergeUniqueTerms(lesson.triggers, options.triggers)
  }

  let entryId
  if (op === 'add') {
    if (rawContent !== '') {
      const incomingHash = computeContentHash(rawContent)
      const dup = incomingHash && options?.allowDuplicate !== true
        ? lesson.entries.find(e => !e.rawOnly && computeContentHash(e.content) === incomingHash)
        : undefined
      if (dup) {
        return {
          ok: true,
          slug,
          entryId: dup.id,
          duplicate: true,
          lesson: existing ?? parseLessonMarkdown(serializeLessonMarkdown(lesson), slug),
        }
      }
      entryId = options?.id || nextLessonEntryId(lesson.entries)
      lesson.entries.push({
        id: entryId,
        content: rawContent,
        added: options?.added || '',
        source: options?.source || 'manual',
        supersedes: options?.supersedes || options?.supersedesId || undefined,
        expires: normalizeExpires(options?.expires),
        pinned: options?.pinned === true,
      })
    }
  } else if (op === 'replace' || op === 'retire') {
    const targetId = options?.targetId || options?.supersedesId
    const idx = lesson.entries.findIndex(e => e.id === targetId)
    if (idx === -1) {
      return { ok: false, reason: 'TARGET_NOT_FOUND', targetId }
    }
    const target = lesson.entries[idx]
    if (target.pinned && !options?.allowPinned) {
      return { ok: false, reason: 'PINNED_PROTECTED', targetId }
    }
    if (op === 'retire') {
      lesson.entries.splice(idx, 1)
      entryId = targetId
    } else {
      if (rawContent === '') return { ok: false, reason: 'CONTENT_REQUIRED' }
      entryId = options?.id || nextLessonEntryId(lesson.entries)
      lesson.entries[idx] = {
        id: entryId,
        content: rawContent,
        added: options?.added || target.added || '',
        source: options?.source || target.source || 'manual',
        supersedes: target.id,
        expires: normalizeExpires(options?.expires, target.expires),
        pinned: options?.pinned === true || target.pinned,
      }
    }
  } else {
    return { ok: false, reason: `UNSUPPORTED_OP:${op}` }
  }

  const markdown = serializeLessonMarkdown(lesson)
  await atomicWriteFile(lessonPath(home, slug), markdown)
  const saved = parseLessonMarkdown(markdown, slug)
  lessonStore.writeThrough(home, slug, saved)
  return { ok: true, slug, entryId, lesson: saved }
}

export function matchLessonsInText(home, text, { tags = [] } = {}) {
  const input = String(text ?? '')
  const hasText = input.trim() !== ''
  const lowerText = hasText ? input.toLowerCase() : ''

  const requestedTagSet = new Set(
    (Array.isArray(tags) ? tags : [])
      .map(t => String(t ?? '').trim().toLowerCase())
      .filter(Boolean),
  )
  if (!hasText && requestedTagSet.size === 0) return []

  const matched = []
  for (const { card: lesson, triggers, lowerTagMap } of lessonStore.listActiveRecords(home)) {
    const { bestIndex, bestTrigger } = hasText
      ? findBestTriggerMatch(triggers, input, lowerText)
      : { bestIndex: -1, bestTrigger: undefined }

    const matchedTags = []
    if (requestedTagSet.size > 0) {
      for (const [lowerTag, tag] of lowerTagMap.entries()) {
        if (requestedTagSet.has(lowerTag)) matchedTags.push(tag)
      }
    }

    if (bestIndex !== -1 || matchedTags.length > 0) {
      matched.push({
        lesson,
        matchedTrigger: bestTrigger,
        matchIndex: bestIndex,
        matchedTags,
      })
    }
  }

  return matched.sort((a, b) => {
    const aDual = a.matchedTags.length > 0 && a.matchIndex !== -1 ? 1 : 0
    const bDual = b.matchedTags.length > 0 && b.matchIndex !== -1 ? 1 : 0
    if (bDual !== aDual) return bDual - aDual
    if (b.matchedTags.length !== a.matchedTags.length) return b.matchedTags.length - a.matchedTags.length
    const aHasIdx = a.matchIndex !== -1 ? 1 : 0
    const bHasIdx = b.matchIndex !== -1 ? 1 : 0
    if (bHasIdx !== aHasIdx) return bHasIdx - aHasIdx
    if (a.matchIndex !== b.matchIndex) return a.matchIndex - b.matchIndex
    return a.lesson.slug.localeCompare(b.lesson.slug)
  })
}

export function formatLessonCardForPrompt(lesson) {
  const metaParts = []
  if (lesson.tags.length > 0) metaParts.push(`tags: ${lesson.tags.join(', ')}`)
  if (lesson.triggers.length > 0) metaParts.push(`触发词: ${lesson.triggers.join(', ')}`)
  const metaSuffix = metaParts.length > 0 ? `（${metaParts.join('；')}）` : ''
  const header = `### 避坑经验：${lesson.name}${metaSuffix}`
  const body = lesson.entries.length > 0
    ? lesson.entries.map((entry) => {
      const notes = []
      if (entry.source) notes.push(`来源: ${entry.source}`)
      if (entry.expires) notes.push(`有效期至: ${entry.expires}`)
      return `- ${entry.content}${notes.length > 0 ? `（${notes.join('；')}）` : ''}`
    })
    : ['- （暂无具体避坑条目）']
  return [header, ...body].join('\n')
}

export async function redactLessonsForForget(home, { anchors = [], keyword, force = false, todayDate } = {}) {
  const res = await lessonStore.redactForForget(home, {
    itemField: 'entries',
    canSkipPinned: true,
    serialize: serializeLessonMarkdown,
    anchors,
    keyword,
    force,
    todayDate,
  })
  return {
    updatedLessons: res.updatedSlugs,
    skippedPinnedIds: res.skippedPinnedIds,
  }
}

export function searchLessons(home, { query = '', limit = 10 } = {}) {
  return searchCardRecords(listLessons(home), {
    query,
    limit,
    buildHeaderLower: lesson => [lesson.name, lesson.slug, ...lesson.tags, ...lesson.triggers].filter(Boolean).join(' ').toLowerCase(),
    buildBodyItems: lesson => [
      ...lesson.entries.map(entry => ({
        content: entry.content,
        entryId: entry.id || null,
        source: entry.source || '',
        added: entry.added || '',
      })),
      ...extractExtraCardLines(lesson.raw, '避坑条目', /^[-*]\s*(?:status|tags|triggers):/i).map(line => ({
        content: line,
      })),
    ],
    formatFallbackSummary: (lesson) => {
      const metaParts = []
      if (lesson.tags.length > 0) metaParts.push(`tags: ${lesson.tags.join(', ')}`)
      if (lesson.triggers.length > 0) metaParts.push(`triggers: ${lesson.triggers.join(', ')}`)
      const metaText = metaParts.length > 0 ? `(${metaParts.join('; ')})` : '(lesson)'
      const preview = lesson.entries[0]?.content ? ` — ${lesson.entries[0].content}` : ''
      return `${metaText}${preview}`
    },
    toHit: (lesson, score) => ({
      kind: 'lesson',
      slug: lesson.slug,
      name: lesson.name,
      tags: [...lesson.tags],
      ...score,
    }),
  })
}
