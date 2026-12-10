// Pure client workflow status helpers (free of React imports so host/unit tests
// can verify stage labels, duration formatting, and strip state directly).
import { ct } from './copy.js'

const STAGE_INFO = {
  waiting_approval: { tone: 'danger', step: 2, zh: '待审批', en: 'Approval', pulse: false },
  waiting_user: { tone: 'warn', step: 3, zh: '等你拍板', en: 'Waiting', pulse: false },
  reviewing: { tone: 'accent', step: 2, zh: '验收评审中', en: 'Reviewing', pulse: true },
  worker_running: { tone: 'accent', step: 1, zh: '执行中', en: 'Running', pulse: true },
  blocked: { tone: 'danger', step: 1, zh: '已阻塞', en: 'Blocked', pulse: false },
  queued: { tone: '', step: 0, zh: '排队中', en: 'Queued', pulse: false },
  done: { tone: 'ok', step: 3, zh: '已完成', en: 'Done', pulse: false },
  failed: { tone: 'danger', step: 3, zh: '已失败', en: 'Failed', pulse: false },
  cancelled: { tone: '', step: 3, zh: '已取消', en: 'Cancelled', pulse: false },
}

export const WORKFLOW_STEP_LABELS = [
  ['建单', 'Queued'],
  ['执行', 'Execute'],
  ['验收', 'Verify'],
  ['交付', 'Deliver'],
]

export function stageMeta(stage) {
  const info = STAGE_INFO[stage] ?? STAGE_INFO.queued
  return {
    tone: info.tone,
    step: info.step,
    pulse: info.pulse,
    label: ct(info.zh, info.en),
  }
}

export function formatElapsedCompact(ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  const totalSec = Math.floor(safe / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  if (min < 60) return `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`
}

export function summarizeWorkflowStrip(ctrlWorkflows) {
  const activeCount = ctrlWorkflows?.activeCount ?? 0
  const runningCount = ctrlWorkflows?.runningCount ?? 0
  const waitingCount = ctrlWorkflows?.waitingCount ?? 0
  const items = Array.isArray(ctrlWorkflows?.items) ? ctrlWorkflows.items : []
  const lead = items[0] ?? null
  return {
    activeCount,
    runningCount,
    waitingCount,
    lead,
    hasActive: activeCount > 0,
  }
}
