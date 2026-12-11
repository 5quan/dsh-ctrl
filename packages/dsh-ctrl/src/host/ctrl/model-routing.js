// Task-direction model recommendations, Worker/Reviewer role defaults,
// and 1-level quota/429 fallback configuration (dsh-ctrl#26).
import { splitRef } from '../text.js'

export const MODEL_DIRECTIONS = ['coding', 'research', 'writing', 'fast', 'strong', 'reviewer']
export const CTRL_MODELS_META_KEY = 'ctrl_models_v1'

const DIRECTION_SET = new Set(MODEL_DIRECTIONS)
const TOP_KEYS = new Set(['workerDefault', 'reviewerDefault', 'fallback', 'directions'])
const DIR_KEYS = new Set(['model', 'note'])
const NOTE_MAX = 200
const QUOTA_ERROR_RE = /(?:\b429\b|rate[_\s-]?limit|too many requests|quota|insufficient[_\s-]?quota|resource[_\s-]?exhausted|usage[_\s-]?limit|throttl)/i

const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })

export function isQuotaOrRateLimitError(errorText) {
  if (typeof errorText !== 'string' || errorText.trim() === '') return false
  return QUOTA_ERROR_RE.test(errorText)
}

function emptyDirections() {
  const out = {}
  for (const dir of MODEL_DIRECTIONS) {
    out[dir] = { model: '', note: '' }
  }
  return out
}

function cleanString(value, max = 300) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, max)
}

function normalizeRawConfig(raw) {
  const base = {
    workerDefault: '',
    reviewerDefault: '',
    fallback: '',
    directions: emptyDirections(),
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  base.workerDefault = cleanString(raw.workerDefault)
  base.reviewerDefault = cleanString(raw.reviewerDefault)
  base.fallback = cleanString(raw.fallback)
  if (raw.directions && typeof raw.directions === 'object' && !Array.isArray(raw.directions)) {
    for (const dir of MODEL_DIRECTIONS) {
      const entry = raw.directions[dir]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      base.directions[dir] = {
        model: cleanString(entry.model),
        note: cleanString(entry.note, NOTE_MAX),
      }
    }
  }
  return base
}

function mergeConfigs(defaults, stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return defaults
  const merged = {
    workerDefault: typeof stored.workerDefault === 'string' ? cleanString(stored.workerDefault) : defaults.workerDefault,
    reviewerDefault: typeof stored.reviewerDefault === 'string' ? cleanString(stored.reviewerDefault) : defaults.reviewerDefault,
    fallback: typeof stored.fallback === 'string' ? cleanString(stored.fallback) : defaults.fallback,
    directions: emptyDirections(),
  }
  const storedDirs = stored.directions && typeof stored.directions === 'object' && !Array.isArray(stored.directions)
    ? stored.directions
    : {}
  for (const dir of MODEL_DIRECTIONS) {
    const defEntry = defaults.directions[dir]
    const stEntry = storedDirs[dir]
    if (stEntry && typeof stEntry === 'object' && !Array.isArray(stEntry)) {
      merged.directions[dir] = {
        model: typeof stEntry.model === 'string' ? cleanString(stEntry.model) : defEntry.model,
        note: typeof stEntry.note === 'string' ? cleanString(stEntry.note, NOTE_MAX) : defEntry.note,
      }
    } else {
      merged.directions[dir] = { ...defEntry }
    }
  }
  return merged
}

export function install(rt) {
  function getCtrlModels() {
    const defaults = normalizeRawConfig(rt.config?.ctrl?.models)
    if (!rt.hasTicketStore?.()) return defaults
    try {
      const stored = rt.openTicketStore().getMeta(CTRL_MODELS_META_KEY)
      return mergeConfigs(defaults, stored)
    } catch (error) {
      rt.warn?.('ds-bot: read ctrl_models failed: %s', error?.message ?? error)
      return defaults
    }
  }

  async function validateModelRef(rawValue, label) {
    if (rawValue === null || rawValue === '') return ''
    if (typeof rawValue !== 'string') {
      throw invalid(`${label} must be a string model ref.`)
    }
    const trimmed = rawValue.trim()
    if (trimmed === '') return ''
    if (typeof rt.resolveModel === 'function') {
      try {
        return await rt.resolveModel(trimmed)
      } catch (error) {
        throw invalid(error?.message ?? `Invalid model for ${label}.`)
      }
    }
    if (!splitRef(trimmed)) {
      throw invalid(`Invalid model ref "${trimmed}" for ${label}; expected provider/model.`)
    }
    return trimmed
  }

  async function setCtrlModels(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw invalid('Model configuration must be an object.')
    }
    for (const key of Object.keys(input)) {
      if (!TOP_KEYS.has(key)) {
        throw invalid(`Unknown model configuration field "${key}".`)
      }
    }

    const current = getCtrlModels()
    const next = {
      workerDefault: input.workerDefault !== undefined
        ? await validateModelRef(input.workerDefault, 'workerDefault')
        : current.workerDefault,
      reviewerDefault: input.reviewerDefault !== undefined
        ? await validateModelRef(input.reviewerDefault, 'reviewerDefault')
        : current.reviewerDefault,
      fallback: input.fallback !== undefined
        ? await validateModelRef(input.fallback, 'fallback')
        : current.fallback,
      directions: emptyDirections(),
    }

    for (const dir of MODEL_DIRECTIONS) {
      next.directions[dir] = { ...current.directions[dir] }
    }

    if (input.directions !== undefined) {
      if (!input.directions || typeof input.directions !== 'object' || Array.isArray(input.directions)) {
        throw invalid('directions must be an object.')
      }
      for (const [dir, entry] of Object.entries(input.directions)) {
        if (!DIRECTION_SET.has(dir)) {
          throw invalid(`Unknown model direction "${dir}". Valid: ${MODEL_DIRECTIONS.join(', ')}.`)
        }
        if (entry === null) {
          next.directions[dir] = { model: '', note: '' }
          continue
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw invalid(`Direction "${dir}" must be an object with model/note.`)
        }
        for (const field of Object.keys(entry)) {
          if (!DIR_KEYS.has(field)) {
            throw invalid(`Unknown field "${field}" in direction "${dir}".`)
          }
        }
        const model = entry.model !== undefined
          ? await validateModelRef(entry.model, `directions.${dir}.model`)
          : next.directions[dir].model
        let note = next.directions[dir].note
        if (entry.note !== undefined) {
          if (entry.note !== null && typeof entry.note !== 'string') {
            throw invalid(`directions.${dir}.note must be a string.`)
          }
          note = cleanString(entry.note ?? '', NOTE_MAX)
        }
        next.directions[dir] = { model, note }
      }
    }

    rt.openTicketStore().setMeta(CTRL_MODELS_META_KEY, next)
    return next
  }

  function resolveDirectionModel(direction) {
    if (typeof direction !== 'string') return undefined
    const key = direction.trim().toLowerCase()
    if (!DIRECTION_SET.has(key)) return undefined
    const ref = getCtrlModels().directions[key]?.model
    return typeof ref === 'string' && ref !== '' ? ref : undefined
  }

  function formatModelRecommendations() {
    const cfg = getCtrlModels()
    const lines = []
    const roleParts = []
    if (cfg.workerDefault) roleParts.push(`workerDefault=${cfg.workerDefault}`)
    if (cfg.reviewerDefault) roleParts.push(`reviewerDefault=${cfg.reviewerDefault}`)
    if (cfg.fallback) roleParts.push(`fallback=${cfg.fallback}`)
    if (roleParts.length > 0) {
      lines.push(`- Role defaults: ${roleParts.join(', ')}`)
    }
    for (const dir of MODEL_DIRECTIONS) {
      const entry = cfg.directions[dir]
      if (!entry.model && !entry.note) continue
      const modelPart = entry.model || '(role/Chief default)'
      const notePart = entry.note ? ` — ${entry.note}` : ''
      lines.push(`- ${dir}: ${modelPart}${notePart}`)
    }
    if (lines.length === 0) return ''
    return `\n## Task-direction model recommendations (for ticket_dispatch)\n${lines.join('\n')}`
  }

  rt.ctrlModels = {
    directions: MODEL_DIRECTIONS,
    getCtrlModels,
    setCtrlModels,
    resolveDirectionModel,
    formatModelRecommendations,
    isQuotaOrRateLimitError,
  }
}
