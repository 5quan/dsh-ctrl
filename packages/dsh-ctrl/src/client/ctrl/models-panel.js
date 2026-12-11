// Hot-reloadable task-direction model recommendations, Worker/Reviewer defaults,
// and 1-level 429/quota fallback settings (dsh-ctrl#26).
import { createElement as h, useEffect, useState } from 'react'
import { hostText } from '../i18n.js'
import { ct } from './copy.js'

const DIRECTIONS = [
  { id: 'coding', zh: '编程 / 工程实现', en: 'Coding & engineering' },
  { id: 'research', zh: '调研 / 检索分析', en: 'Research & analysis' },
  { id: 'writing', zh: '写作 / 文案文档', en: 'Writing & docs' },
  { id: 'fast', zh: '轻量快响应', en: 'Fast / lightweight' },
  { id: 'strong', zh: '复杂强推理', en: 'Strong reasoning' },
  { id: 'reviewer', zh: '独立验收评审', en: 'Independent reviewer' },
]

function emptyConfig() {
  const directions = {}
  for (const dir of DIRECTIONS) {
    directions[dir.id] = { model: '', note: '' }
  }
  return {
    workerDefault: '',
    reviewerDefault: '',
    fallback: '',
    directions,
  }
}

function normalizeConfig(raw) {
  const base = emptyConfig()
  if (!raw || typeof raw !== 'object') return base
  base.workerDefault = typeof raw.workerDefault === 'string' ? raw.workerDefault : ''
  base.reviewerDefault = typeof raw.reviewerDefault === 'string' ? raw.reviewerDefault : ''
  base.fallback = typeof raw.fallback === 'string' ? raw.fallback : ''
  for (const dir of DIRECTIONS) {
    const entry = raw.directions?.[dir.id]
    if (entry && typeof entry === 'object') {
      base.directions[dir.id] = {
        model: typeof entry.model === 'string' ? entry.model : '',
        note: typeof entry.note === 'string' ? entry.note : '',
      }
    }
  }
  return base
}

function ModelSelect({ value, models, label, emptyLabel, onChange, disabled }) {
  const hasValue = Boolean(value) && !models.some(m => m.ref === value)
  return h('select', {
    className: 'bt-select bt-ctrl-models-select',
    'aria-label': label,
    value,
    disabled,
    onChange: event => onChange(event.target.value),
  },
  h('option', { value: '' }, emptyLabel),
  hasValue ? h('option', { value }, value) : null,
  models.map(entry => h('option', { key: entry.ref, value: entry.ref },
    entry.name && entry.name !== entry.id ? `${entry.ref} (${entry.name})` : entry.ref)))
}

export function CtrlModelsSection({ actions, run, Section, Row }) {
  const [form, setForm] = useState(null)
  const [models, setModels] = useState([])
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const enabled = typeof actions?.ctrlModelsGet === 'function' && typeof actions?.ctrlModelsSet === 'function'

  useEffect(() => {
    if (!enabled) return
    let alive = true
    void Promise.resolve(actions.ctrlModelsGet())
      .then((res) => {
        if (!alive || !res) return
        setForm(normalizeConfig(res.config))
        setModels(Array.isArray(res.models) ? res.models : [])
      })
      .catch(() => {})
    return () => { alive = false }
  }, [enabled])

  if (!enabled || form === null) return null

  const updateRole = (field, value) => {
    setSaved(false)
    setForm(prev => ({ ...prev, [field]: value }))
  }

  const updateDirection = (dirId, field, value) => {
    setSaved(false)
    setForm(prev => ({
      ...prev,
      directions: {
        ...prev.directions,
        [dirId]: {
          ...prev.directions[dirId],
          [field]: value,
        },
      },
    }))
  }

  const saveConfig = async (payload = form) => {
    if (saving) return
    setSaving(true)
    setSaved(false)
    try {
      const ok = await run(
        Promise.resolve(actions.ctrlModelsSet(payload))
          .then((res) => {
            if (res?.config) setForm(normalizeConfig(res.config))
            setSaved(true)
          })
          .catch((failure) => {
            throw new Error(hostText(failure?.message ?? String(failure)))
          }),
      )
      if (!ok) setSaved(false)
    } finally {
      setSaving(false)
    }
  }

  const resetAll = () => {
    const empty = emptyConfig()
    setForm(empty)
    void saveConfig(empty)
  }

  const inheritLabel = ct('（继承上层默认）', '(Inherit default)')

  return h(Section, { title: ct('Worker 模型分工与任务方向推荐', 'Worker model routing & direction presets') },
    h(Row, {
      label: ct('Worker 默认模型', 'Default Worker model'),
      hint: ct('未指定 model 或方向推荐时，后台 Worker 使用该模型（留空则继承 Chief 模型）。', 'Used by background Workers when neither explicit model nor direction preset is set.'),
    }, h(ModelSelect, {
      value: form.workerDefault,
      models,
      label: ct('Worker 默认模型', 'Default Worker model'),
      emptyLabel: inheritLabel,
      disabled: saving,
      onChange: value => updateRole('workerDefault', value),
    })),
    h(Row, {
      label: ct('Reviewer 默认模型', 'Default Reviewer model'),
      hint: ct('独立验收评审优先使用异构模型（留空则回退 Chief 模型）。', 'Used by Independent Reviewer sessions for heterogeneous verification.'),
    }, h(ModelSelect, {
      value: form.reviewerDefault,
      models,
      label: ct('Reviewer 默认模型', 'Default Reviewer model'),
      emptyLabel: inheritLabel,
      disabled: saving,
      onChange: value => updateRole('reviewerDefault', value),
    })),
    h(Row, {
      label: ct('配额 / 429 兜底模型', 'Quota / 429 fallback model'),
      hint: ct('主模型触发限额或 429 时自动降级重试 1 次（留空则不降级）。', 'Retried once automatically if the primary model fails with 429 or quota errors.'),
    }, h(ModelSelect, {
      value: form.fallback,
      models,
      label: ct('配额 / 429 兜底模型', 'Quota / 429 fallback model'),
      emptyLabel: ct('（不启用兜底）', '(Disabled)'),
      disabled: saving,
      onChange: value => updateRole('fallback', value),
    })),
    DIRECTIONS.map((dir) => {
      const entry = form.directions[dir.id] ?? { model: '', note: '' }
      const title = `${dir.id} · ${ct(dir.zh, dir.en)}`
      return h('div', { key: dir.id, className: 'bt-set-row bt-ctrl-models-dir-row' },
        h('div', { className: 'bt-set-copy' },
          h('span', null, title),
          h('input', {
            type: 'text',
            className: 'bt-input bt-ctrl-models-note',
            maxLength: 200,
            disabled: saving,
            'aria-label': ct('{dir} 推荐说明', '{dir} recommendation note', { dir: dir.id }),
            placeholder: ct('可选一句话适用场景说明（供 Chief 选型参考）', 'Optional short note for Chief'),
            value: entry.note,
            onChange: event => updateDirection(dir.id, 'note', event.target.value),
          })),
        h('div', { className: 'bt-set-control' },
          h(ModelSelect, {
            value: entry.model,
            models,
            label: title,
            emptyLabel: inheritLabel,
            disabled: saving,
            onChange: value => updateDirection(dir.id, 'model', value),
          })))
    }),
    h('div', { className: 'bt-set-row bt-ctrl-models-footer' },
      h('span', { className: 'bt-ctrl-note' }, saved ? h('span', { className: 'bt-ctrl-ok' }, ct('已保存并热生效', 'Saved & active')) : ct('保存后立即热生效，无需重启', 'Takes effect immediately without restart')),
      h('div', { className: 'bt-ctrl-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: resetAll }, ct('清空全部', 'Clear all')),
        h('button', { type: 'button', className: 'bt-ctrl-btn-primary', disabled: saving, onClick: () => saveConfig(form) }, saving ? ct('保存中…', 'Saving…') : ct('保存分工配置', 'Save routing')))))
}
