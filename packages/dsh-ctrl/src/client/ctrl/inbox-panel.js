// Minimal "Needs Attention" sidebar pill (zero space when healthy/empty) and
// unified inbox dialog aggregating approvals, attention tickets, and buffer items.
import { createElement as h, Fragment, useCallback, useEffect, useState } from 'react'
import { CloseIcon } from '../icons.js'
import { useEscape } from '../overlay-hooks.js'
import { hostText } from '../i18n.js'
import { ct } from './copy.js'

export function InboxBadge({ roster, actions, wide }) {
  const inbox = roster.ctrlInbox
  const total = inbox?.total ?? 0
  if (total <= 0) return null
  const label = ct('待我处理 · {n}', 'Needs attention · {n}', { n: total })
  if (!wide) {
    return h('div', { className: 'bt-ctrl-inbox-wrap' },
      h('button', {
        type: 'button',
        className: 'bt-ctrl-inbox-pill',
        'data-rail': '',
        title: label,
        'aria-label': label,
        onClick: () => actions.openCtrlInbox(),
      }, h('span', { className: 'bt-ctrl-inbox-count' }, total > 99 ? '99+' : String(total))))
  }
  return h('div', { className: 'bt-ctrl-inbox-wrap' },
    h('button', {
      type: 'button',
      className: 'bt-ctrl-inbox-pill',
      'aria-label': label,
      onClick: () => actions.openCtrlInbox(),
    },
    h('span', { className: 'bt-ctrl-inbox-label' },
      h('span', { className: 'bt-ctrl-inbox-dot', 'aria-hidden': true }),
      ct('待我处理', 'Needs attention')),
    h('span', { className: 'bt-ctrl-inbox-count' }, String(total))))
}

function ticketReasonLabel(reason) {
  if (reason === 'waiting_user') return { tone: 'warn', text: ct('等你拍板', 'Waiting user') }
  if (reason === 'due') return { tone: 'danger', text: ct('到期/逾期', 'Due') }
  if (reason === 'review') return { tone: 'accent', text: ct('待验收', 'Review') }
  return { tone: '', text: reason }
}

export function CtrlInboxDialog({ roster, actions, leaving = false }) {
  const [data, setData] = useState(null)
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const close = useCallback(() => actions.closeCtrlInbox(), [actions])
  useEscape(close)

  const reload = useCallback(async () => {
    try {
      const next = await actions.ctrlInbox()
      setData(next)
      setError('')
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    }
  }, [actions])

  useEffect(() => { void reload() }, [])

  const answerApproval = async (id, choice) => {
    setBusyId(id)
    setError('')
    try {
      await actions.answerApproval(id, choice)
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const handleMemory = async (id, approve) => {
    setBusyId(id)
    setError('')
    try {
      await actions.ctrlMemoryConfirm(approve ? { approveIds: [id], rejectIds: [], settleNow: true } : { approveIds: [], rejectIds: [id], settleNow: false })
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const openMemoryBuffer = () => {
    const targetId = roster.mainBotId || roster.bots?.[0]?.id
    actions.closeCtrlInbox()
    if (targetId) actions.openMemory(targetId, 'buffer')
  }

  const resolveDecision = async (id, optionId) => {
    setBusyId(id)
    setError('')
    try {
      await actions.ctrlDecisionResolve(id, optionId)
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const ackNotice = async (payload) => {
    setBusyId(payload?.id ?? '__all__')
    setError('')
    try {
      await actions.ctrlAttentionAck(payload)
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const toggleQuietHours = async (enabled) => {
    setBusyId('__quiet__')
    setError('')
    try {
      await actions.ctrlAttentionSet({ quietHoursEnabled: enabled })
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const approvals = data?.approvals ?? []
  const tickets = data?.tickets ?? []
  const memoryPending = data?.memoryPending ?? []
  const decisionCards = data?.decisionCards ?? []
  const notices = data?.notices ?? []
  const attention = data?.attention ?? null
  const total = data?.total ?? 0

  return h('div', { className: 'bt-mem-layer', 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-scrim bt-mem-scrim', onMouseDown: close }),
    h('div', { className: 'bt-mem', role: 'dialog', 'aria-modal': true, 'aria-label': ct('待我处理', 'Needs attention') },
      h('div', { className: 'bt-mem-head' },
        h('h2', null, ct('待我处理', 'Needs attention')),
        data ? h('span', { className: 'bt-mem-status' }, total === 0 ? ct('已清空', 'All clear') : ct('{n} 项待处理', '{n} item(s)', { n: total })) : null,
        h('span', { className: 'bt-mem-head-gap' }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void reload() }, ct('刷新', 'Refresh')),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': ct('关闭待办面板', 'Close inbox'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'bt-ctrl-body' },
        error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
        data !== null && attention
          ? h('div', { className: 'bt-ctrl-att-bar' },
              h('div', { className: 'bt-ctrl-tags' },
                h('span', {
                  className: 'bt-ctrl-tag',
                  'data-tone': attention.quietNow ? 'warn' : (attention.prefs?.quietHoursEnabled ? 'accent' : undefined),
                }, attention.quietNow
                  ? ct('勿扰生效中', 'Quiet active')
                  : (attention.prefs?.quietHoursEnabled ? ct('勿扰已开启', 'Quiet armed') : ct('勿扰已关闭', 'Quiet off'))),
                h('span', { className: 'bt-ctrl-note' }, `${attention.prefs?.quietStart ?? '23:00'}–${attention.prefs?.quietEnd ?? '08:00'}`),
                attention.silentPendingCount > 0
                  ? h('span', { className: 'bt-ctrl-tag' }, ct('次日晨报待汇总 {n} 条', '{n} queued for briefing', { n: attention.silentPendingCount }))
                  : null),
              typeof actions.ctrlAttentionSet === 'function'
                ? h('button', {
                    type: 'button',
                    className: 'bt-soft bt-soft-sm',
                    disabled: busyId === '__quiet__',
                    onClick: () => void toggleQuietHours(!(attention.prefs?.quietHoursEnabled === true)),
                  }, attention.prefs?.quietHoursEnabled ? ct('关闭勿扰', 'Disable quiet') : ct('开启勿扰', 'Enable quiet'))
                : null)
          : null,
        data === null
          ? h('div', { className: 'bt-ctrl-empty' }, ct('正在汇总待办事项…', 'Loading pending items…'))
          : total === 0
            ? h('div', { className: 'bt-ctrl-empty' }, ct('当前没有待审批操作、到期工单或待确认记忆。', 'Everything is caught up.'))
            : h(Fragment, null,
                approvals.length > 0 ? h('section', { className: 'bt-ctrl-list' },
                  h('div', { className: 'bt-ctrl-section-head' }, h('h3', null, ct('待审批操作 ({n})', 'Pending approvals ({n})', { n: approvals.length }))),
                  approvals.map(entry => h('div', { key: entry.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'danger' }, entry.tool || 'tool'),
                        entry.worker ? h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, `Worker · ${entry.ticketId}`) : null,
                        entry.botName ? h('span', { className: 'bt-ctrl-note' }, entry.botName) : null),
                      h('div', { className: 'bt-ctrl-actions' },
                        h('button', { type: 'button', className: 'bt-ctrl-btn-primary', disabled: busyId === entry.id, onClick: () => void answerApproval(entry.id, 'allow') }, ct('批准一次', 'Allow')),
                        h('button', { type: 'button', className: 'bt-ctrl-btn-danger', disabled: busyId === entry.id, onClick: () => void answerApproval(entry.id, 'reject') }, ct('拒绝', 'Reject')))),
                    entry.detail?.code || entry.detail?.text || entry.reason
                      ? h('div', { className: 'bt-ctrl-meta' }, entry.detail?.code || entry.detail?.text || entry.reason)
                      : null))) : null,
                tickets.length > 0 ? h('section', { className: 'bt-ctrl-list' },
                  h('div', { className: 'bt-ctrl-section-head' }, h('h3', null, ct('待处理 / 到期工单 ({n})', 'Attention tickets ({n})', { n: tickets.length }))),
                  tickets.map(ticket => h('div', { key: ticket.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-pane', style: { gap: '4px' } },
                        h('div', { className: 'bt-ctrl-tags' },
                          ticket.reasons.map((r) => {
                            const tag = ticketReasonLabel(r)
                            return h('span', { key: r, className: 'bt-ctrl-tag', 'data-tone': tag.tone || undefined }, tag.text)
                          }),
                          h('span', { className: 'bt-ctrl-note' }, `${ticket.id}${ticket.ownerBotName ? ` · ${ticket.ownerBotName}` : ''}`)),
                        h('div', { className: 'bt-ctrl-card-title' }, ticket.title)),
                      h('button', {
                        type: 'button',
                        className: 'bt-soft bt-soft-sm',
                        onClick: () => {
                          const target = ticket.ownerBotId || roster.mainBotId
                          close()
                          if (target) actions.openSession(target)
                        },
                      }, ct('前往对话', 'Open chat'))),
                    ticket.waitingOn || ticket.nextStep
                      ? h('div', { className: 'bt-ctrl-meta' }, [ticket.waitingOn ? `${ct('等待', 'Waiting')}: ${ticket.waitingOn}` : '', ticket.nextStep ? `${ct('下一步', 'Next')}: ${ticket.nextStep}` : ''].filter(Boolean).join(' · '))
                      : null))) : null,
                decisionCards.length > 0 ? h('section', { className: 'bt-ctrl-list' },
                  h('div', { className: 'bt-ctrl-section-head' }, h('h3', null, ct('预调研决策卡 ({n})', 'Pre-work decisions ({n})', { n: decisionCards.length }))),
                  decisionCards.map(card => h('div', { key: card.id, className: 'bt-ctrl-dc-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, ct('预调研', 'Pre-work')),
                        card.eventSource ? h('span', { className: 'bt-ctrl-note' }, card.eventSource) : null)),
                    h('div', { className: 'bt-ctrl-card-title' }, card.title),
                    h('div', { className: 'bt-ctrl-meta' }, card.summary),
                    h('div', { className: 'bt-ctrl-actions' },
                      (card.options ?? []).map(opt => h('button', {
                        key: opt.id,
                        type: 'button',
                        className: opt.action === 'dismiss'
                          ? 'bt-soft bt-soft-sm'
                          : (opt.id === card.recommendedOptionId ? 'bt-ctrl-btn-primary' : 'bt-soft bt-soft-sm'),
                        disabled: busyId === card.id,
                        onClick: () => void resolveDecision(card.id, opt.id),
                      }, opt.label)))))) : null,
                memoryPending.length > 0 ? h('section', { className: 'bt-ctrl-list' },
                  h('div', { className: 'bt-ctrl-section-head' },
                    h('h3', null, ct('待确认记忆 ({n})', 'Pending memory ({n})', { n: memoryPending.length })),
                    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: openMemoryBuffer }, ct('前往批量审核', 'Review all'))),
                  memoryPending.map(item => h('div', { key: item.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, item.target || 'profile'),
                        item.logical_date ? h('span', { className: 'bt-ctrl-note' }, item.logical_date) : null),
                      h('div', { className: 'bt-ctrl-actions' },
                        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId === item.id, onClick: () => void handleMemory(item.id, true) }, ct('批准', 'Approve')),
                        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId === item.id, onClick: () => void handleMemory(item.id, false) }, ct('驳回', 'Reject')))),
                    h('div', { className: 'bt-ctrl-meta' }, item.content)))) : null,
                notices.length > 0 ? h('section', { className: 'bt-ctrl-list' },
                  h('div', { className: 'bt-ctrl-section-head' },
                    h('h3', null, ct('后台动态 ({n})', 'Background updates ({n})', { n: notices.length })),
                    typeof actions.ctrlAttentionAck === 'function'
                      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId === '__all__', onClick: () => void ackNotice({ all: true }) }, ct('全部已读', 'Mark all read'))
                      : null),
                  notices.map(notice => h('div', { key: notice.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-pane', style: { gap: '4px' } },
                        h('div', { className: 'bt-ctrl-tags' },
                          h('span', { className: 'bt-ctrl-tag' }, `${notice.source || 'ctrl'} · ${notice.reason || 'normal'}`),
                          notice.occurrences > 1 ? h('span', { className: 'bt-ctrl-note' }, `x${notice.occurrences}`) : null),
                        h('div', { className: 'bt-ctrl-card-title' }, notice.title)),
                      h('button', {
                        type: 'button',
                        className: 'bt-soft bt-soft-sm',
                        disabled: busyId === notice.id || busyId === '__all__',
                        onClick: () => void ackNotice({ id: notice.id }),
                      }, ct('已读', 'Dismiss'))),
                    notice.summary ? h('div', { className: 'bt-ctrl-meta' }, notice.summary) : null))) : null))))
}

export function CtrlAttentionSection({ actions, run, Section, Row, Switch }) {
  const [form, setForm] = useState(null)
  const [status, setStatus] = useState({ quietNow: false, silentPendingCount: 0 })
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const enabled = typeof actions?.ctrlAttentionGet === 'function' && typeof actions?.ctrlAttentionSet === 'function'

  useEffect(() => {
    if (!enabled) return
    let alive = true
    void Promise.resolve(actions.ctrlAttentionGet())
      .then((res) => {
        if (!alive || !res?.prefs) return
        setForm({
          quietHoursEnabled: res.prefs.quietHoursEnabled === true,
          quietStart: res.prefs.quietStart ?? '23:00',
          quietEnd: res.prefs.quietEnd ?? '08:00',
          cooldownMinutes: Number.isInteger(res.prefs.cooldownMinutes) ? res.prefs.cooldownMinutes : 30,
        })
        setStatus({
          quietNow: res.quietNow === true,
          silentPendingCount: Number(res.silentPendingCount) || 0,
        })
      })
      .catch(() => {})
    return () => { alive = false }
  }, [enabled])

  if (!enabled || form === null) return null

  const savePrefs = async (nextPayload = form) => {
    if (saving) return
    setSaving(true)
    setSaved(false)
    try {
      const ok = await run(
        Promise.resolve(actions.ctrlAttentionSet(nextPayload))
          .then((res) => {
            if (res?.prefs) {
              setForm({
                quietHoursEnabled: res.prefs.quietHoursEnabled === true,
                quietStart: res.prefs.quietStart ?? '23:00',
                quietEnd: res.prefs.quietEnd ?? '08:00',
                cooldownMinutes: Number.isInteger(res.prefs.cooldownMinutes) ? res.prefs.cooldownMinutes : 30,
              })
              setStatus(prev => ({ ...prev, quietNow: res.quietNow === true }))
            }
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

  return h(Section, { title: ct('注意力管家与勿扰时段', 'Attention manager & quiet hours') },
    h(Row, {
      label: ct('启用勿扰时段', 'Enable quiet hours'),
      hint: ct('开启后，非紧急事件在勿扰窗口内自动静默并汇入次日晨报（阻塞审批、失败与临近死线仍会穿透）。', 'Defers non-urgent updates into the morning briefing during quiet hours; blocking approvals, failures, and imminent deadlines still break through.'),
    }, Switch ? h(Switch, {
      label: ct('启用勿扰时段', 'Enable quiet hours'),
      on: form.quietHoursEnabled,
      onChange: (value) => {
        const next = { ...form, quietHoursEnabled: value }
        setForm(next)
        void savePrefs({ quietHoursEnabled: value })
      },
    }) : null),
    h(Row, {
      label: ct('勿扰起止时间', 'Quiet hours window'),
      hint: ct('支持跨夜时段（例如 23:00 至 08:00）。', 'Supports overnight wrap (for example 23:00 to 08:00).'),
    }, h('div', { className: 'bt-ctrl-att-times' },
      h('input', {
        type: 'time',
        className: 'bt-input bt-ctrl-att-time',
        'aria-label': ct('勿扰开始时间', 'Quiet start time'),
        disabled: saving,
        value: form.quietStart,
        onChange: (event) => { setSaved(false); setForm(prev => ({ ...prev, quietStart: event.target.value })) },
      }),
      h('span', { className: 'bt-ctrl-note' }, '–'),
      h('input', {
        type: 'time',
        className: 'bt-input bt-ctrl-att-time',
        'aria-label': ct('勿扰结束时间', 'Quiet end time'),
        disabled: saving,
        value: form.quietEnd,
        onChange: (event) => { setSaved(false); setForm(prev => ({ ...prev, quietEnd: event.target.value })) },
      }))),
    h(Row, {
      label: ct('防刷屏冷却（分钟）', 'Anti-spam cooldown (minutes)'),
      hint: ct('同一工单或同一外部事件在冷却窗口内合并去重（0 表示不节流）。', 'Merges repeat alerts for the same ticket or event within this window (0 disables).'),
    }, h('input', {
      type: 'number',
      min: 0,
      max: 1440,
      step: 5,
      className: 'bt-input bt-ctrl-att-num',
      'aria-label': ct('防刷屏冷却分钟数', 'Cooldown minutes'),
      disabled: saving,
      value: String(form.cooldownMinutes),
      onChange: (event) => {
        setSaved(false)
        const n = Number(event.target.value)
        setForm(prev => ({ ...prev, cooldownMinutes: Number.isFinite(n) ? Math.max(0, Math.min(1440, Math.trunc(n))) : 0 }))
      },
    })),
    h('div', { className: 'bt-set-row bt-ctrl-models-footer' },
      h('span', { className: 'bt-ctrl-note' }, saved
        ? h('span', { className: 'bt-ctrl-ok' }, ct('已保存并热生效', 'Saved & active'))
        : ct('{state} · 次日晨报待汇总 {n} 条', '{state} · {n} queued for briefing', {
            state: status.quietNow ? ct('当前处于勿扰时段', 'Quiet hours active now') : ct('当前正常推送', 'Normal routing active'),
            n: status.silentPendingCount,
          })),
      h('button', {
        type: 'button',
        className: 'bt-ctrl-btn-primary',
        disabled: saving,
        onClick: () => void savePrefs(form),
      }, saving ? ct('保存中…', 'Saving…') : ct('保存注意力设置', 'Save attention'))))
}
