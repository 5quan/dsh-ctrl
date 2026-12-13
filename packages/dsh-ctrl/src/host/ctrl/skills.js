// Unified Skill registry, progressive disclosure provider, user Skill persistence,
// and Worker SOP assembly (#24). Zero eager SQLite creation on read paths.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
export const PROVIDER = 'ds-bot-ctrl-skills'
export const BUNDLED_RANK = 520
export const USER_RANK = 450

const DESCRIPTION_MAX = 300
const CONTENT_MAX = 24_000
const DEFAULT_MAX_SKILLS = 2
const DEFAULT_MAX_CHARS = 6000
const BUNDLED_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'skills')

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })

function parseTermList(raw) {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item ?? '').trim()).filter(Boolean)
  }
  const text = String(raw ?? '').trim()
  if (text === '') return []
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  return inner
    .split(',')
    .map(item => item.trim().replace(/^['"]|['"]$/g, '').trim())
    .filter(Boolean)
}

export function normalizeSkillSlug(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return SKILL_SLUG_RE.test(cleaned) ? cleaned : ''
}

export function parseSkillMarkdown(raw, filePath = 'SKILL.md') {
  const text = String(raw ?? '')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)
  if (!frontmatter) {
    throw invalid(`${PROVIDER}: ${filePath} is missing YAML frontmatter`)
  }
  const metadata = {}
  for (const rawLine of frontmatter[1].split(/\r?\n/)) {
    const match = /^([a-zA-Z][\w-]*):\s*(.*)$/.exec(rawLine.trim())
    if (!match) continue
    metadata[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '')
  }
  const description = typeof metadata.description === 'string' ? metadata.description.trim() : ''
  if (description === '') {
    throw invalid(`${PROVIDER}: ${filePath} has no description`)
  }
  const name = typeof metadata.name === 'string' && metadata.name.trim() !== ''
    ? metadata.name.trim()
    : ''
  return {
    name,
    description,
    triggers: parseTermList(metadata.triggers),
    directions: parseTermList(metadata.directions).map(d => d.toLowerCase()),
    tags: parseTermList(metadata.tags),
    content: text.slice(frontmatter[0].length).trim(),
    raw: text,
  }
}

export function formatSkillMarkdown({
  name,
  description,
  triggers = [],
  directions = [],
  tags = [],
  content,
} = {}) {
  const slug = String(name ?? '').trim()
  if (!SKILL_SLUG_RE.test(slug)) {
    throw invalid(`Invalid skill name "${name}". Use lowercase letters, digits, and hyphens.`)
  }
  const cleanDesc = String(description ?? '').replace(/\r?\n+/g, ' ').trim()
  if (cleanDesc === '' || cleanDesc.length > DESCRIPTION_MAX) {
    throw invalid(`Skill description must be 1-${DESCRIPTION_MAX} characters.`)
  }
  const cleanBody = String(content ?? '').trim()
  if (cleanBody === '' || cleanBody.length > CONTENT_MAX) {
    throw invalid(`Skill content must be 1-${CONTENT_MAX} characters.`)
  }

  const lines = [
    '---',
    `name: ${slug}`,
    `description: ${cleanDesc}`,
  ]
  const cleanTriggers = parseTermList(triggers)
  const cleanDirections = parseTermList(directions).map(d => d.toLowerCase())
  const cleanTags = parseTermList(tags)
  if (cleanTriggers.length > 0) lines.push(`triggers: ${cleanTriggers.join(', ')}`)
  if (cleanDirections.length > 0) lines.push(`directions: ${cleanDirections.join(', ')}`)
  if (cleanTags.length > 0) lines.push(`tags: ${cleanTags.join(', ')}`)
  lines.push('---', '', cleanBody, '')
  return lines.join('\n')
}

function atomicWriteSync(filePath, content) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.tmp.${process.pid}.${randomUUID().slice(0, 8)}`)
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, filePath)
}

function resolveInsideDir(baseDir, slug) {
  if (!SKILL_SLUG_RE.test(String(slug ?? ''))) {
    throw invalid(`Invalid skill slug "${slug}".`)
  }
  const root = resolve(baseDir)
  const dir = resolve(root, slug)
  if (!dir.startsWith(`${root}${sep}`)) {
    throw invalid('Skill path escapes user skills directory.')
  }
  return dir
}

export function createSkillsApi(rt, { bundledDir = BUNDLED_SKILLS_DIR, userDir } = {}) {
  const resolvedUserDir = userDir ?? join(rt.home, 'skills')

  function scanDirectory(baseDir, { source, rank }) {
    if (!baseDir || !existsSync(baseDir)) return []
    let entries = []
    try {
      entries = readdirSync(baseDir, { withFileTypes: true })
    } catch (error) {
      rt.warn?.('ds-bot: scanning skills directory %s failed: %s', baseDir, error?.message ?? error)
      return []
    }
    const items = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const directory = join(baseDir, entry.name)
      const locator = join(directory, 'SKILL.md')
      if (!existsSync(locator)) continue
      try {
        const parsed = parseSkillMarkdown(readFileSync(locator, 'utf8'), locator)
        const name = parsed.name || entry.name
        items.push({
          name,
          description: parsed.description,
          invocation: { modelInvocable: true, userInvocable: true },
          provider: PROVIDER,
          source,
          rank,
          resourceBase: { kind: 'directory', path: directory.split(sep).join('/') },
          locator,
          triggers: parsed.triggers,
          directions: parsed.directions,
          tags: parsed.tags,
        })
      } catch (error) {
        rt.warn?.('ds-bot: skipping invalid SKILL.md at %s: %s', locator, error?.message ?? error)
      }
    }
    return items
  }

  function listSkills() {
    const all = [
      ...scanDirectory(resolvedUserDir, { source: 'user', rank: USER_RANK }),
      ...scanDirectory(bundledDir, { source: 'bundled', rank: BUNDLED_RANK }),
    ].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))

    const byName = new Map()
    for (const item of all) {
      if (!byName.has(item.name)) byName.set(item.name, item)
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  function getSkill(name) {
    const cleanName = typeof name === 'string' ? name.trim() : ''
    if (!cleanName) return null
    const candidate = listSkills().find(item => item.name === cleanName)
    if (!candidate) return null
    const parsed = parseSkillMarkdown(readFileSync(candidate.locator, 'utf8'), candidate.locator)
    return {
      ...candidate,
      description: parsed.description,
      triggers: parsed.triggers,
      directions: parsed.directions,
      tags: parsed.tags,
      content: parsed.content,
      raw: parsed.raw,
    }
  }

  function saveUserSkill({
    name,
    description,
    content,
    triggers = [],
    directions = [],
    tags = [],
    overwrite = false,
  } = {}) {
    const slug = String(name ?? '').trim()
    const targetDir = resolveInsideDir(resolvedUserDir, slug)
    const filePath = join(targetDir, 'SKILL.md')
    if (!overwrite && existsSync(filePath)) {
      return { ok: false, reason: 'ALREADY_EXISTS', slug, path: filePath }
    }
    const markdown = formatSkillMarkdown({
      name: slug,
      description,
      triggers,
      directions,
      tags,
      content,
    })
    atomicWriteSync(filePath, markdown)
    return {
      ok: true,
      slug,
      name: slug,
      path: filePath,
      description: String(description ?? '').replace(/\r?\n+/g, ' ').trim(),
    }
  }

  function deleteUserSkill(name) {
    const slug = String(name ?? '').trim()
    const targetDir = resolveInsideDir(resolvedUserDir, slug)
    if (!existsSync(targetDir)) {
      return { ok: true, deleted: false, slug }
    }
    rmSync(targetDir, { recursive: true, force: true })
    return { ok: true, deleted: true, slug }
  }

  function resolveSkillsForWorker({
    explicitNames = [],
    direction = '',
    matchText = '',
    maxSkills = DEFAULT_MAX_SKILLS,
    maxChars = DEFAULT_MAX_CHARS,
  } = {}) {
    const catalog = listSkills()
    if (catalog.length === 0 || maxSkills <= 0 || maxChars <= 0) {
      return { matched: [], text: '' }
    }

    const byName = new Map(catalog.map(item => [item.name, item]))
    const picked = []
    const seen = new Set()

    for (const rawName of Array.isArray(explicitNames) ? explicitNames : []) {
      const cleanName = typeof rawName === 'string' ? rawName.trim() : ''
      if (!cleanName || seen.has(cleanName)) continue
      const item = byName.get(cleanName)
      if (!item) continue
      seen.add(cleanName)
      picked.push({ item, reason: 'explicit', score: 100 })
      if (picked.length >= maxSkills) break
    }

    if (picked.length < maxSkills) {
      const normDirection = typeof direction === 'string' ? direction.trim().toLowerCase() : ''
      const lowerText = typeof matchText === 'string' ? matchText.toLowerCase() : ''
      const scored = []
      for (const item of catalog) {
        if (seen.has(item.name)) continue
        let score = 0
        const reasons = []
        if (normDirection && item.directions.includes(normDirection)) {
          score += 10
          reasons.push(`direction:${normDirection}`)
        }
        let triggerScore = 0
        const hitTriggers = []
        if (lowerText !== '') {
          for (const trigger of item.triggers) {
            const needle = trigger.toLowerCase()
            if (needle && lowerText.includes(needle)) {
              triggerScore = Math.min(18, triggerScore + 6)
              hitTriggers.push(trigger)
            }
          }
        }
        score += triggerScore
        if (hitTriggers.length > 0) reasons.push(`triggers:${hitTriggers.slice(0, 3).join(',')}`)
        if (score >= 6) {
          scored.push({ item, score, reason: reasons.join(';') })
        }
      }
      scored.sort((a, b) => b.score - a.score || a.item.rank - b.item.rank || a.item.name.localeCompare(b.item.name))
      for (const entry of scored) {
        if (picked.length >= maxSkills) break
        seen.add(entry.item.name)
        picked.push(entry)
      }
    }

    if (picked.length === 0) return { matched: [], text: '' }

    const blocks = []
    const matched = []
    let usedChars = 0

    for (const entry of picked) {
      let full
      try {
        full = getSkill(entry.item.name)
      } catch (error) {
        rt.warn?.('ds-bot: reading skill %s failed: %s', entry.item.name, error?.message ?? error)
        continue
      }
      if (!full?.content) continue
      const header = `### Skill: ${full.name} (${full.source})\n`
      const remaining = maxChars - usedChars - header.length - 4
      if (remaining <= 80) break
      const body = full.content.length <= remaining
        ? full.content
        : `${full.content.slice(0, remaining - 1).trimEnd()}…`
      const block = `${header}${body}`
      blocks.push(block)
      usedChars += block.length + 2
      matched.push({
        name: full.name,
        source: full.source,
        reason: entry.reason,
        description: full.description,
      })
    }

    return {
      matched,
      text: blocks.join('\n\n'),
    }
  }

  function provider() {
    return {
      name: PROVIDER,
      list: () => Promise.resolve(listSkills()),
      async get(item) {
        const cleanName = typeof item?.name === 'string' ? item.name.trim() : ''
        const full = cleanName ? getSkill(cleanName) : null
        if (full) return full
        if (item?.locator && existsSync(item.locator)) {
          const parsed = parseSkillMarkdown(readFileSync(item.locator, 'utf8'), item.locator)
          return { ...item, description: parsed.description, content: parsed.content }
        }
        throw invalid(`${PROVIDER}: skill "${cleanName || 'unknown'}" not found`)
      },
    }
  }

  return {
    bundledDir,
    userDir: resolvedUserDir,
    listSkills,
    getSkill,
    saveUserSkill,
    deleteUserSkill,
    resolveSkillsForWorker,
    provider,
  }
}

export function install(rt) {
  const api = createSkillsApi(rt)
  rt.ctrlSkills = api
  const register = skillsService => {
    if (typeof skillsService?.registerProvider === 'function') {
      skillsService.registerProvider(() => api.provider())
    }
  }
  if (typeof rt.ctx.inject === 'function') {
    rt.ctx.inject({ skills: null }, sub => register(sub.skills))
  } else if (rt.ctx.get?.('skills') !== undefined) {
    register(rt.ctx.get('skills'))
  }
}
