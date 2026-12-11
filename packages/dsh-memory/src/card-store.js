import { readdirSync, readFileSync, statSync, unlinkSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'
import { detectPromptInjection, detectSecret } from './guard.js'
import { parseMetaParts } from './profile.js'
import { atomicWriteFile, slugifyName, triggerMatchIndex } from './util.js'

const META_RE = /\s*`\[([^\]]+)\]`\s*$/

export function safeStat(targetPath) {
  try {
    return statSync(targetPath)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

export function validateCardWrite({ name, content, op = 'add', blockPromptInjection = true }) {
  const rawName = String(name ?? '').trim()
  if (rawName === '') {
    return { ok: false, reason: 'NAME_REQUIRED' }
  }
  const rawContent = String(content ?? '').trim()
  if (rawContent !== '' && op !== 'retire') {
    const secret = detectSecret(rawContent)
    if (secret.detected) {
      return {
        ok: false,
        reason: secret.code,
        kind: secret.kind,
        message: secret.message,
      }
    }
    if (blockPromptInjection !== false) {
      const inj = detectPromptInjection(`${rawName}\n${rawContent}`)
      if (inj.detected) {
        return {
          ok: false,
          reason: inj.code,
          kind: inj.kind,
          message: inj.message,
        }
      }
    }
  }
  return { ok: true, rawName, rawContent }
}

export function parseSectionedCard(raw, slug, { sectionHeading, onHeaderLine, onBullet }) {
  const lines = String(raw ?? '').split(/\r?\n/)
  let name = slug
  let inSection = false

  for (const line of lines) {
    const h1 = /^#\s+(.+?)\s*$/.exec(line)
    if (h1 && name === slug) {
      name = h1[1].trim()
      continue
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line)
    if (h2) {
      inSection = h2[1].trim() === sectionHeading
      continue
    }
    if (!inSection) {
      onHeaderLine(line)
      continue
    }
    const bullet = /^[-*]\s+(.+?)\s*$/.exec(line)
    if (!bullet) continue
    const body = bullet[1]
    const metaMatch = META_RE.exec(body)
    const meta = metaMatch ? parseMetaParts(metaMatch[1]) : { pinned: false }
    const content = metaMatch ? body.slice(0, metaMatch.index).trim() : body.trim()
    onBullet({ content, meta, rawLine: line })
  }

  return { name, raw: String(raw ?? '') }
}

export function findBestTriggerMatch(triggers, text, lowerText) {
  let bestIndex = -1
  let bestTrigger
  for (const trigger of triggers) {
    const idx = triggerMatchIndex(trigger, text, lowerText)
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx
      bestTrigger = trigger
    }
  }
  return { bestIndex, bestTrigger }
}

export function createCardStore({
  dirName,
  slugPrefix,
  parseMarkdown,
  indexExtra,
  findExtraCandidateSlug,
  matchesQuery,
  buildActiveRecord,
}) {
  const homeCaches = new Map()

  const dirOf = home => join(home, dirName)
  const slugOf = name => slugifyName(name, slugPrefix)
  const pathOf = (home, slug) => join(dirOf(home), `${slug}.md`)

  function getCacheState(home) {
    const key = resolve(String(home ?? ''))
    let cache = homeCaches.get(key)
    if (!cache) {
      cache = {
        homeKey: key,
        initialized: false,
        dirMtimeMs: null,
        entriesBySlug: new Map(),
        dirtySlugs: new Set(),
        dirty: true,
        generation: 1,
        slugByLowerSlug: new Map(),
        slugByLowerName: new Map(),
        extraIndexes: new Map(),
        orderedList: [],
        activeList: [],
        watchRefCount: 0,
        watcher: null,
      }
      homeCaches.set(key, cache)
    }
    return cache
  }

  function closeCacheWatcher(cache) {
    if (!cache?.watcher) return
    try {
      cache.watcher.close()
    } catch {}
    cache.watcher = null
  }

  function ensureWatcherAttached(home, cache) {
    if (!cache || cache.watchRefCount <= 0 || cache.watcher) return
    const dir = dirOf(home)
    if (!safeStat(dir)) return
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        cache.dirty = true
        cache.generation += 1
        if (typeof filename === 'string' && filename.endsWith('.md')) {
          cache.dirtySlugs.add(filename.slice(0, -3))
        }
        if (!safeStat(dir)) {
          closeCacheWatcher(cache)
        }
      })
      watcher.on('error', () => {
        cache.dirty = true
        closeCacheWatcher(cache)
      })
      cache.watcher = watcher
    } catch {}
  }

  function rebuildDerivedIndexes(cache) {
    const entries = [...cache.entriesBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug))
    cache.slugByLowerSlug = new Map()
    cache.slugByLowerName = new Map()
    cache.extraIndexes = new Map()
    cache.orderedList = []
    cache.activeList = []

    for (const entry of entries) {
      const card = entry.card
      cache.orderedList.push(card)
      const lowerSlug = card.slug.toLowerCase()
      if (!cache.slugByLowerSlug.has(lowerSlug)) cache.slugByLowerSlug.set(lowerSlug, card.slug)
      const lowerName = card.name.toLowerCase()
      if (!cache.slugByLowerName.has(lowerName)) cache.slugByLowerName.set(lowerName, card.slug)
      indexExtra?.(cache.extraIndexes, card)
      if (card.status !== 'archived') {
        cache.activeList.push(buildActiveRecord(card))
      }
    }
  }

  function loadEntryFromFile(dir, file, prev) {
    const slug = file.slice(0, -3)
    const filePath = join(dir, file)
    const st = safeStat(filePath)
    if (!st) return null
    if (prev && !prev.forceReload && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return prev
    }
    const raw = readFileSync(filePath, 'utf8')
    return {
      slug,
      mtimeMs: st.mtimeMs,
      size: st.size,
      card: parseMarkdown(raw, slug),
      forceReload: false,
    }
  }

  function syncCache(home, { verifyFiles } = {}) {
    const cache = getCacheState(home)
    const dir = dirOf(home)
    const dirStat = safeStat(dir)
    if (!dirStat) {
      if (!cache.initialized || cache.entriesBySlug.size > 0 || cache.dirMtimeMs !== null) {
        cache.entriesBySlug.clear()
        cache.dirtySlugs.clear()
        cache.dirMtimeMs = null
        cache.initialized = true
        cache.dirty = false
        cache.generation += 1
        rebuildDerivedIndexes(cache)
      }
      closeCacheWatcher(cache)
      return cache
    }

    ensureWatcherAttached(home, cache)

    const dirChanged = cache.dirMtimeMs !== dirStat.mtimeMs
    const needsFileVerify = verifyFiles === true || (!cache.watcher && verifyFiles !== false)
    if (cache.initialized && !cache.dirty && !dirChanged && !needsFileVerify) {
      return cache
    }

    let changed = false
    if (!cache.initialized || dirChanged || (cache.dirty && cache.dirtySlugs.size === 0)) {
      const files = readdirSync(dir)
        .filter(name => name.endsWith('.md'))
        .sort()
      const nextSlugs = new Set()
      for (const file of files) {
        const slug = file.slice(0, -3)
        nextSlugs.add(slug)
        const prev = cache.entriesBySlug.get(slug)
        const next = loadEntryFromFile(dir, file, prev)
        if (!next) continue
        if (!prev || next !== prev) {
          cache.entriesBySlug.set(slug, next)
          changed = true
        }
      }
      for (const existingSlug of cache.entriesBySlug.keys()) {
        if (!nextSlugs.has(existingSlug)) {
          cache.entriesBySlug.delete(existingSlug)
          changed = true
        }
      }
    } else if (cache.dirty && cache.dirtySlugs.size > 0) {
      for (const slug of cache.dirtySlugs) {
        const prev = cache.entriesBySlug.get(slug)
        const next = loadEntryFromFile(dir, `${slug}.md`, prev ? { ...prev, forceReload: true } : null)
        if (!next) {
          if (prev) {
            cache.entriesBySlug.delete(slug)
            changed = true
          }
        } else {
          cache.entriesBySlug.set(slug, next)
          changed = true
        }
      }
    } else if (needsFileVerify) {
      for (const [slug, prev] of cache.entriesBySlug.entries()) {
        const next = loadEntryFromFile(dir, `${slug}.md`, prev)
        if (!next) {
          cache.entriesBySlug.delete(slug)
          changed = true
        } else if (next !== prev) {
          cache.entriesBySlug.set(slug, next)
          changed = true
        }
      }
    }

    cache.dirtySlugs.clear()
    cache.dirMtimeMs = dirStat.mtimeMs
    cache.initialized = true
    cache.dirty = false

    if (changed || cache.orderedList.length !== cache.entriesBySlug.size) {
      cache.generation += 1
      rebuildDerivedIndexes(cache)
    }
    return cache
  }

  function writeThrough(home, slug, card) {
    const cache = getCacheState(home)
    const dirStat = safeStat(dirOf(home))
    const fileStat = card ? safeStat(pathOf(home, slug)) : null
    ensureWatcherAttached(home, cache)
    if (fileStat && card) {
      cache.entriesBySlug.set(slug, {
        slug,
        mtimeMs: fileStat.mtimeMs,
        size: fileStat.size,
        card,
        forceReload: false,
      })
    } else {
      cache.entriesBySlug.delete(slug)
    }
    cache.dirtySlugs.delete(slug)
    cache.dirMtimeMs = dirStat?.mtimeMs ?? null
    cache.initialized = true
    cache.dirty = false
    cache.generation += 1
    rebuildDerivedIndexes(cache)
  }

  function invalidateCache(home, slug) {
    const cache = getCacheState(home)
    cache.generation += 1
    cache.dirty = true
    if (typeof slug === 'string' && slug.trim() !== '') {
      cache.dirtySlugs.add(slug.trim())
    } else {
      cache.dirtySlugs.clear()
      cache.initialized = false
    }
  }

  function getCacheGeneration(home) {
    return getCacheState(home).generation
  }

  function watchDir(home) {
    const cache = getCacheState(home)
    cache.watchRefCount += 1
    ensureWatcherAttached(home, cache)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      cache.watchRefCount = Math.max(0, cache.watchRefCount - 1)
      if (cache.watchRefCount === 0) {
        closeCacheWatcher(cache)
      }
    }
  }

  function listCards(home, { verifyFiles } = {}) {
    return [...syncCache(home, { verifyFiles }).orderedList]
  }

  function listActiveRecords(home) {
    return syncCache(home).activeList
  }

  function readCard(home, nameOrSlug) {
    const query = String(nameOrSlug ?? '').trim()
    if (query === '') return undefined
    const lower = query.toLowerCase()
    const targetSlug = slugOf(query)
    const cache = syncCache(home, { verifyFiles: false })

    const candidateSlug = (
      cache.slugByLowerSlug.get(lower)
      ?? (cache.entriesBySlug.has(targetSlug) ? targetSlug : undefined)
      ?? cache.slugByLowerName.get(lower)
      ?? findExtraCandidateSlug?.(cache.extraIndexes, lower)
      ?? targetSlug
    )

    if (candidateSlug) {
      const filePath = pathOf(home, candidateSlug)
      const st = safeStat(filePath)
      if (!st) {
        if (cache.entriesBySlug.has(candidateSlug)) {
          cache.entriesBySlug.delete(candidateSlug)
          cache.generation += 1
          rebuildDerivedIndexes(cache)
        }
      } else {
        const prev = cache.entriesBySlug.get(candidateSlug)
        if (!prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size || cache.dirtySlugs.has(candidateSlug)) {
          const raw = readFileSync(filePath, 'utf8')
          const parsed = parseMarkdown(raw, candidateSlug)
          cache.entriesBySlug.set(candidateSlug, {
            slug: candidateSlug,
            mtimeMs: st.mtimeMs,
            size: st.size,
            card: parsed,
            forceReload: false,
          })
          cache.dirtySlugs.delete(candidateSlug)
          cache.generation += 1
          rebuildDerivedIndexes(cache)
          if (matchesQuery(parsed, lower, targetSlug)) {
            return parsed
          }
        } else if (matchesQuery(prev.card, lower, targetSlug)) {
          return prev.card
        }
      }
    }

    const verified = syncCache(home, { verifyFiles: true })
    return verified.orderedList.find(card => matchesQuery(card, lower, targetSlug))
  }

  function deleteCard(home, nameOrSlug, { itemField, force = false } = {}) {
    const card = readCard(home, nameOrSlug)
    if (!card) return { ok: false, reason: 'NOT_FOUND' }
    if (!force && card[itemField].some(item => item.pinned)) {
      return { ok: false, reason: 'PINNED_PROTECTED', slug: card.slug }
    }
    try {
      unlinkSync(pathOf(home, card.slug))
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    writeThrough(home, card.slug, null)
    return { ok: true, slug: card.slug }
  }

  async function redactForForget(home, {
    itemField,
    canSkipPinned = false,
    serialize,
    anchors = [],
    keyword,
    force = false,
    todayDate,
  } = {}) {
    const anchorSet = new Set((anchors ?? []).filter(Boolean))
    const lowerKeyword = typeof keyword === 'string' && keyword.trim() !== '' ? keyword.trim().toLowerCase() : undefined
    if (anchorSet.size === 0 && lowerKeyword === undefined) {
      return { updatedSlugs: [], skippedPinnedIds: [] }
    }

    const updatedSlugs = []
    const skippedPinnedIds = []
    const markerText = `[已按用户要求遗忘 · ${todayDate}]`

    for (const card of listCards(home)) {
      let changed = false
      const nextItems = card[itemField].map((item) => {
        const hitAnchor = [...anchorSet].some(a => item.rawLine?.includes(a))
        const hitKeyword = lowerKeyword !== undefined && item.content.toLowerCase().includes(lowerKeyword)
        if (!hitAnchor && !hitKeyword) return item
        if (canSkipPinned && item.pinned && !force) {
          skippedPinnedIds.push(item.id ? `${card.slug}:${item.id}` : card.slug)
          return item
        }
        changed = true
        return {
          rawOnly: true,
          rawLine: `- ${markerText}`,
          pinned: false,
        }
      })
      if (changed) {
        const nextRaw = serialize({ ...card, [itemField]: nextItems })
        await atomicWriteFile(pathOf(home, card.slug), nextRaw)
        writeThrough(home, card.slug, parseMarkdown(nextRaw, card.slug))
        updatedSlugs.push(card.slug)
      }
    }

    return { updatedSlugs, skippedPinnedIds }
  }

  return {
    dirOf,
    slugOf,
    pathOf,
    watchDir,
    invalidateCache,
    getCacheGeneration,
    writeThrough,
    listCards,
    listActiveRecords,
    readCard,
    deleteCard,
    redactForForget,
  }
}
