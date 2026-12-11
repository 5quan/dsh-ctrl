// Workflow status badge, composer dock status strip with inline interactive
// approval/memory cards, and full workflow modal (#35). Single-path execution
// status only (no parallel worker racing).
import { createElement as h, Fragment, useCallback, useEffect, useState } from 'react'
import { CloseIcon } from '../icons.js'
import { useEscape } from '../overlay-hooks.js'
import { hostText } from '../i18n.js'
import { ct } from './copy.js'
import { formatElapsedCompact, stageMeta, summarizeWorkflowStrip, WORKFLOW_STEP_LABELS } from './workflow-helpers.js'

export function WorkflowBadge({ roster, actions, wide }) {
  const wf = roster.ctrlWorkflows
  const activeCount = wf?.activeCount ?? 0
  if (activeCount <= 0) return null
  const runningCount = wf?.runningCount ?? 0
  const label = ct('工作流 · {n}', 'Workflows · {n}', { n: activeCount })

  if (!wide) {
    return h('div', { className: 'bt-ctrl-wf-badge-wrap' },
      h('button', {
        type: 'button',
        className: 'bt-ctrl-wf-pill',
        'data-rail': '',
        'data-running': runningCount > 0 ? 'true' : undefined,
        title: label,
        'aria-label': label,
        onClick: () => actions.openCtrlWorkflows(),
      }, h('span', { className: 'bt-ctrl-wf-count' }, activeCount > 99 ? '99+' : String(activeCount))))
  }

  return h('div', { className: 'bt-ctrl-wf-badge-wrap' },
    h('button', {
      type: 'button',
      className: 'bt-ctrl-wf-pill',
      'data-running': runningCount > 0 ? 'true' : undefined,
      'aria-label': label,
      onClick: () => actions.openCtrlWorkflows(),
    },
    h('span', { className: 'bt-ctrl-wf-label' },
      h('span', { className: `bt-ctrl-wf-dot${runningCount > 0 ? ' is-live' : ''}`, 'aria-hidden': true }),
      runningCount > 0
        ? ct('工作流执行中', 'Active workflows')
        : ct('工作流状态', 'Workflows')),
    h('span', { className: 'bt-ctrl-wf-count' }, String(activeCount))))
}

export function CtrlWorkflowDock({ useRoster, actions }) {
  const roster = useRoster(value => value)
  const [busyId, setBusyId] = useState('')
  const wf = roster.ctrlWorkflows
  const summary = summarizeWorkflowStrip(wf)
  const approvals = Array.isArray(wf?.approvals) ? wf.approvals : []
  const memoryPending = Array.isArray(wf?.memoryPending) ? wf.memoryPending : []

  const answerApproval = async (id, choice) => {
    setBusyId(id)
    try {
      await actions.answerApproval(id, choice)
    } catch (error) {
      actions.reportError?.(error, 'approval-answer')
    } finally {
      setBusyId('')
    }
  }

  const confirmMemory = async (id, approve) => {
    setBusyId(id)
    try {
      await actions.ctrlMemoryConfirm(
        approve
          ? { approveIds: [id], rejectIds: [], settleNow: true, reason: 'timeline quick approve' }
          : { approveIds: [], rejectIds: [id], settleNow: false, reason: 'timeline quick reject' },
      )
    } catch (error) {
      actions.reportError?.(error, 'ctrl-memory-confirm')
    } finally {
      setBusyId('')
    }
  }

  const resolveDecision = async (id, optionId) => {
    setBusyId(id)
    try {
      await actions.ctrlDecisionResolve(id, optionId)
    } catch (error) {
      actions.reportError?.(error, 'ctrl-decision-resolve')
    } finally {
      setBusyId('')
    }
  }

  const decisionCards = Array.isArray(wf?.decisionCards) ? wf.decisionCards : []
  if (!summary.hasActive && approvals.length === 0 && memoryPending.length === 0 && decisionCards.length === 0) {
    return null
  }

  const lead = summary.lead
  const leadMeta = lead ? stageMeta(lead.stage) : null

  return h('div', { className: 'bt-ctrl-wf-dock' },
    summary.hasActive ? h('button', {
      type: 'button',
      className: 'bt-ctrl-wf-strip',
      onClick: () => actions.openCtrlWorkflows(),
    },
    h('span', { className: `bt-ctrl-wf-dot${summary.runningCount > 0 ? ' is-live' : ''}`, 'aria-hidden': true }),
    leadMeta ? h('span', { className: 'bt-ctrl-tag', 'data-tone': leadMeta.tone || undefined }, leadMeta.label) : null,
    h('span', { className: 'bt-ctrl-wf-strip-title' }, lead ? lead.title : ct('{n} 项工作流进行中', '{n} active workflows', { n: summary.activeCount })),
    lead?.elapsedMs ? h('span', { className: 'bt-ctrl-note' }, formatElapsedCompact(lead.elapsedMs)) : null,
    lead?.tokenUsage > 0 ? h('span', { className: 'bt-ctrl-note' }, `${lead.tokenUsage} tok`) : null,
    summary.activeCount > 1 ? h('span', { className: 'bt-ctrl-row-badge' }, `+${summary.activeCount - 1}`) : null,
    h('span', { className: 'bt-ctrl-wf-strip-action' }, ct('详情', 'Details'))) : null,
    approvals.slice(0, 1).map(ap => h('div', { key: ap.id, className: 'bt-ctrl-inline-card' },
      h('div', { className: 'bt-ctrl-inline-body' },
        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'danger' }, ap.tool || 'approval'),
        h('span', { className: 'bt-ctrl-inline-text' }, ap.reason || ap.detail?.code || ap.detail?.text || ct('需要操作授权', 'Approval required'))),
      h('div', { className: 'bt-ctrl-actions' },
        h('button', { type: 'button', className: 'bt-ctrl-btn-primary bt-ctrl-btn-xs', disabled: busyId === ap.id, onClick: () => void answerApproval(ap.id, 'allow') }, ct('批准一次', 'Allow')),
        h('button', { type: 'button', className: 'bt-ctrl-btn-danger bt-ctrl-btn-xs', disabled: busyId === ap.id, onClick: () => void answerApproval(ap.id, 'reject') }, ct('拒绝', 'Reject'))))),
    memoryPending.slice(0, 1).map(item => h('div', { key: item.id, className: 'bt-ctrl-inline-card' },
      h('div', { className: 'bt-ctrl-inline-body' },
        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, item.source_type === 'dream' ? 'Dream' : (item.target || 'memory')),
        h('span', { className: 'bt-ctrl-inline-text' }, item.content)),
      h('div', { className: 'bt-ctrl-actions' },
        h('button', { type: 'button', className: 'bt-ctrl-btn-primary bt-ctrl-btn-xs', disabled: busyId === item.id, onClick: () => void confirmMemory(item.id, true) }, ct('入库', 'Accept')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId === item.id, onClick: () => void confirmMemory(item.id, false) }, ct('驳回', 'Reject'))))),
    decisionCards.slice(0, 1).map(card => h('div', { key: card.id, className: 'bt-ctrl-dc-card' },
      h('div', { className: 'bt-ctrl-dc-head' },
        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, ct('预调研决策', 'Pre-work')),
        h('span', { className: 'bt-ctrl-dc-title' }, card.title)),
      h('div', { className: 'bt-ctrl-meta' }, card.summary),
      h('div', { className: 'bt-ctrl-actions' },
        (card.options ?? []).map(opt => h('button', {
          key: opt.id,
          type: 'button',
          className: opt.action === 'dismiss'
            ? 'bt-soft bt-soft-sm'
            : (opt.id === card.recommendedOptionId ? 'bt-ctrl-btn-primary bt-ctrl-btn-xs' : 'bt-soft bt-soft-sm'),
          disabled: busyId === card.id,
          onClick: () => void resolveDecision(card.id, opt.id),
        }, opt.label))))))
}

function WorkflowSteps({ stage }) {
  const meta = stageMeta(stage)
  return h('div', { className: 'bt-ctrl-wf-steps', role: 'group', 'aria-label': ct('阶段进度', 'Stage progress') },
    WORKFLOW_STEP_LABELS.map(([zh, en], idx) => {
      const done = idx < meta.step
      const active = idx === meta.step && stage !== 'done'
      return h('span', {
        key: en,
        className: `bt-ctrl-wf-step${done ? ' is-done' : ''}${active ? ' is-active' : ''}`,
      }, ct(zh, en))
    }))
}

export function CtrlWorkflowDialog({ roster, actions, leaving = false }) {
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('active')
  const [busyId, setBusyId] = useState('')
  const [error, setError] = useState('')
  const close = useCallback(() => actions.closeCtrlWorkflows(), [actions])
  useEscape(close)

  const reload = useCallback(async () => {
    try {
      const next = await actions.ctrlWorkflows()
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
      await actions.ctrlMemoryConfirm(
        approve
          ? { approveIds: [id], rejectIds: [], settleNow: true }
          : { approveIds: [], rejectIds: [id], settleNow: false },
      )
      await reload()
    } catch (failure) {
      setError(hostText(failure?.message ?? String(failure)))
    } finally {
      setBusyId('')
    }
  }

  const handleDecision = async (id, optionId) => {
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

  const workflows = data?.workflows ?? []
  const recentCompleted = data?.recentCompleted ?? []
  const approvals = data?.approvals ?? []
  const memoryPending = data?.memoryPending ?? []
  const decisionCards = data?.decisionCards ?? []
  const attentionCount = approvals.length + memoryPending.length + decisionCards.length

  const renderWorkflowCard = (item, completed = false) => {
    const meta = stageMeta(completed ? item.status : item.stage)
    const assignment = item.latestAssignment
    const artifacts = assignment?.artifacts ?? []
    return h('div', { key: item.id, className: 'bt-ctrl-card' },
      h('div', { className: 'bt-ctrl-card-head' },
        h('div', { className: 'bt-ctrl-pane', style: { gap: '6px' } },
          h('div', { className: 'bt-ctrl-tags' },
            h('span', { className: 'bt-ctrl-tag', 'data-tone': meta.tone || undefined }, meta.label),
            item.direction ? h('span', { className: 'bt-ctrl-tag' }, item.direction) : null,
            item.model ? h('span', { className: 'bt-ctrl-note' }, item.model) : null,
            item.elapsedMs > 0 ? h('span', { className: 'bt-ctrl-note' }, formatElapsedCompact(item.elapsedMs)) : null,
            item.tokenUsage > 0 ? h('span', { className: 'bt-ctrl-note' }, `${item.tokenUsage} tok`) : null),
          h('div', { className: 'bt-ctrl-card-title' }, item.title),
          !completed ? h(WorkflowSteps, { stage: item.stage }) : null),
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm',
          onClick: () => {
            const target = item.ownerBotId || roster.mainBotId
            close()
            if (target) actions.openSession(target)
          },
        }, ct('前往对话', 'Open chat'))),
      item.waitingOn || item.nextStep || item.blockers || assignment?.summary
        ? h('div', { className: 'bt-ctrl-meta' }, [
          item.waitingOn ? `${ct('等待', 'Waiting')}: ${item.waitingOn}` : '',
          item.nextStep ? `${ct('下一步', 'Next')}: ${item.nextStep}` : '',
          item.blockers ? `${ct('阻塞', 'Blocker')}: ${item.blockers}` : '',
          !item.nextStep && assignment?.summary ? assignment.summary : '',
        ].filter(Boolean).join(' · '))
        : null,
      item.pendingApproval ? h('div', { className: 'bt-ctrl-inline-card' },
        h('div', { className: 'bt-ctrl-inline-body' },
          h('span', { className: 'bt-ctrl-tag', 'data-tone': 'danger' }, item.pendingApproval.tool || 'approval'),
          h('span', { className: 'bt-ctrl-inline-text' }, item.pendingApproval.reason || item.pendingApproval.detail?.code || ct('等待审批继续', 'Approval required'))),
        h('div', { className: 'bt-ctrl-actions' },
          h('button', { type: 'button', className: 'bt-ctrl-btn-primary bt-ctrl-btn-xs', disabled: busyId === item.pendingApproval.id, onClick: () => void answerApproval(item.pendingApproval.id, 'allow') }, ct('批准一次', 'Allow')),
          h('button', { type: 'button', className: 'bt-ctrl-btn-danger bt-ctrl-btn-xs', disabled: busyId === item.pendingApproval.id, onClick: () => void answerApproval(item.pendingApproval.id, 'reject') }, ct('拒绝', 'Reject')))) : null,
      artifacts.length > 0 ? h('div', { className: 'bt-ctrl-tags' },
        artifacts.slice(0, 5).map(art => h('span', { key: art, className: 'bt-ctrl-tag' }, art))) : null)
  }

  return h('div', { className: 'bt-mem-layer', 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-scrim bt-mem-scrim', onMouseDown: close }),
    h('div', { className: 'bt-mem bt-ctrl-mem-wide', role: 'dialog', 'aria-modal': true, 'aria-label': ct('工作流状态', 'Workflow status') },
      h('div', { className: 'bt-mem-head' },
        h('h2', null, ct('工作流状态看板', 'Workflow status')),
        data ? h('span', { className: 'bt-mem-status' }, ct('{a} 进行中 · {r} 执行中', '{a} active · {r} running', { a: data.activeCount ?? 0, r: data.runningCount ?? 0 })) : null,
        h('span', { className: 'bt-mem-head-gap' }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void reload() }, ct('刷新', 'Refresh')),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': ct('关闭工作流看板', 'Close workflows'), onClick: close }, h(CloseIcon))),
      h('div', { className: 'bt-ctrl-tabs', role: 'tablist' },
        [
          ['active', ct('进行中', 'Active'), workflows.length],
          ['actions', ct('待处理卡片', 'Action cards'), attentionCount],
          ['done', ct('近期完成', 'Recent'), recentCompleted.length],
        ].map(([id, label, count]) => h('button', {
          key: id,
          type: 'button',
          role: 'tab',
          className: 'bt-ctrl-tab',
          'aria-selected': tab === id ? 'true' : 'false',
          onClick: () => setTab(id),
        }, label, count > 0 ? h('span', { className: 'bt-ctrl-tab-badge' }, String(count)) : null))),
      h('div', { className: 'bt-ctrl-body' },
        error ? h('div', { className: 'bt-error', role: 'alert', style: { padding: 0 } }, error) : null,
        data === null
          ? h('div', { className: 'bt-ctrl-empty' }, ct('正在读取工作流状态…', 'Loading workflows…'))
          : tab === 'active'
            ? (workflows.length === 0
              ? h('div', { className: 'bt-ctrl-empty' }, ct('当前没有活跃中的后台工作流或工单。', 'No active workflows right now.'))
              : h('div', { className: 'bt-ctrl-list' }, workflows.map(w => renderWorkflowCard(w, false))))
            : tab === 'actions'
              ? (attentionCount === 0
                ? h('div', { className: 'bt-ctrl-empty' }, ct('当前没有待审批操作或待确认记忆提案。', 'No pending action cards.'))
                : h(Fragment, null,
                  approvals.map(ap => h('div', { key: ap.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'danger' }, ap.tool || 'tool'),
                        ap.ticketId ? h('span', { className: 'bt-ctrl-note' }, ap.ticketId) : null),
                      h('div', { className: 'bt-ctrl-actions' },
                        h('button', { type: 'button', className: 'bt-ctrl-btn-primary', disabled: busyId === ap.id, onClick: () => void answerApproval(ap.id, 'allow') }, ct('批准一次', 'Allow')),
                        h('button', { type: 'button', className: 'bt-ctrl-btn-danger', disabled: busyId === ap.id, onClick: () => void answerApproval(ap.id, 'reject') }, ct('拒绝', 'Reject')))),
                    ap.reason || ap.detail?.code || ap.detail?.text
                      ? h('div', { className: 'bt-ctrl-meta' }, ap.reason || ap.detail?.code || ap.detail?.text)
                      : null)),
                  memoryPending.map(item => h('div', { key: item.id, className: 'bt-ctrl-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, item.source_type === 'dream' ? 'Dream' : (item.target || 'profile')),
                        item.logical_date ? h('span', { className: 'bt-ctrl-note' }, item.logical_date) : null),
                      h('div', { className: 'bt-ctrl-actions' },
                        h('button', { type: 'button', className: 'bt-ctrl-btn-primary', disabled: busyId === item.id, onClick: () => void handleMemory(item.id, true) }, ct('批准并落盘', 'Accept & commit')),
                        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busyId === item.id, onClick: () => void handleMemory(item.id, false) }, ct('驳回', 'Reject')))),
                    h('div', { className: 'bt-ctrl-meta' }, item.content))),
                  decisionCards.map(card => h('div', { key: card.id, className: 'bt-ctrl-dc-card' },
                    h('div', { className: 'bt-ctrl-card-head' },
                      h('div', { className: 'bt-ctrl-tags' },
                        h('span', { className: 'bt-ctrl-tag', 'data-tone': 'accent' }, ct('预调研决策卡', 'Decision card')),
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
                        onClick: () => void handleDecision(card.id, opt.id),
                      }, opt.label)))))))
              : (recentCompleted.length === 0
                ? h('div', { className: 'bt-ctrl-empty' }, ct('暂无近期已完成工作流记录。', 'No recently completed workflows.'))
                : h('div', { className: 'bt-ctrl-list' }, recentCompleted.map(w => renderWorkflowCard(w, true)))))))
}
