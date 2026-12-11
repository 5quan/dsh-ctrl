// Natural-language scheduled workflows (#34):
// - Bridges DSH's native `schedule` service to isolated Worker Tickets so
//   recurring routines run cleanly with mandate/acceptance/skill budgets.
// - Preserves `tickets.sqlite` lazy-creation invariant on all read paths.
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { reminderText } from '../schedules.js'
import { output } from '../tools.js'
import { MODEL_DIRECTIONS } from './model-routing.js'
import { TERMINAL_TICKET_STATUSES } from './tickets.js'

const META_KEY = 'scheduled-workflows:list'
const WORKFLOW_NOTICE_SOURCE_KIND = 'dsh-ctrl/scheduled-workflow-notice'
const MAX_WORKFLOWS = 50
const DEFAULT_MANDATE = 'maxSteps: 15, maxTokens: 40000'
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/
const WORKFLOW_MARKER_RE = /\[CTRL_WORKFLOW:(swf-[a-f0-9]+)\]/gi
const ACTIONS = ['create', 'list', 'pause', 'resume', 'delete', 'run_now']
const TIMING_KINDS = ['daily', 'weekly', 'every', 'at', 'cron']

const hostWide = service => typeof service?.edit === 'function'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (typeof part?.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

export function normalizeWorkflowKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

export function extractWorkflowIdsFromScheduleText(rawText) {
  const expanded = reminderText(String(rawText ?? ''))
  const ids = []
  const seen = new Set()
  for (const match of expanded.matchAll(WORKFLOW_MARKER_RE)) {
    const id = match[1]
    if (!seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

function buildScheduleSelector(args) {
  const kind = String(args.timing_kind ?? '').trim().toLowerCase()
  const zone = typeof args.time_zone === 'string' && args.time_zone.trim() !== ''
    ? args.time_zone.trim()
    : (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')

  if (kind === 'daily') {
    if (!TIME_RE.test(String(args.time ?? ''))) {
      throw new Error('For daily workflows, provide `time` in HH:MM (24-hour) format.')
    }
    return {
      hostTiming: { kind: 'daily', daily: { time: `${args.time}:00`, time_zone: zone } },
      legacySelector: { daily: { time: `${args.time}:00`, time_zone: zone } },
      label: `daily ${args.time} (${zone})`,
    }
  }
  if (kind === 'weekly') {
    if (!TIME_RE.test(String(args.time ?? ''))) {
      throw new Error('For weekly workflows, provide `time` in HH:MM (24-hour) format.')
    }
    const weekdays = [...new Set((Array.isArray(args.weekdays) ? args.weekdays : []).map(Number))]
      .filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
      .sort()
    if (weekdays.length === 0) {
      throw new Error('For weekly workflows, provide `weekdays` (integers 1=Mon .. 7=Sun).')
    }
    return {
      hostTiming: { kind: 'weekly', weekly: { time: `${args.time}:00`, time_zone: zone, weekdays } },
      legacySelector: { weekly: { time: `${args.time}:00`, time_zone: zone, weekdays } },
      label: `weekly [${weekdays.join(',')}] ${args.time} (${zone})`,
    }
  }
  if (kind === 'every') {
    const minutes = Number(args.every_minutes)
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) {
      throw new Error('For interval workflows, provide `every_minutes` between 1 and 10080.')
    }
    return {
      hostTiming: { kind: 'every', every_seconds: minutes * 60 },
      legacySelector: { every_seconds: minutes * 60 },
      label: `every ${minutes}m`,
    }
  }
  if (kind === 'at') {
    const parsed = new Date(String(args.at ?? ''))
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
      throw new Error('For one-shot workflows, provide a future ISO-8601 `at` timestamp.')
    }
    const iso = parsed.toISOString()
    return {
      hostTiming: { kind: 'at', at: iso },
      legacySelector: { at: iso },
      label: `at ${iso}`,
    }
  }
  if (kind === 'cron') {
    const expression = String(args.cron ?? '').trim()
    if (!expression || expression.split(/\s+/).length < 5) {
      throw new Error('For cron workflows, provide a valid 5-field `cron` expression.')
    }
    return {
      hostTiming: { kind: 'cron', cron: { expression, time_zone: zone } },
      legacySelector: { cron: { expression, time_zone: zone } },
      label: `cron "${expression}" (${zone})`,
    }
  }
  throw new Error(`Invalid timing_kind "${args.timing_kind}". Use one of: ${TIMING_KINDS.join(', ')}.`)
}

export function install(rt) {
  const { ctx } = rt
  let scheduleService = null
  const inFlightTriggers = new Set()

  const attachSchedule = (sub) => {
    const own = sub.schedule
    scheduleService = own
    sub.effect(() => () => { if (scheduleService === own) scheduleService = null }, 'ds-bot: ctrl scheduled workflows')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['schedule'], attachSchedule)
  } else if (ctx.get?.('schedule') !== undefined) {
    attachSchedule({
      schedule: ctx.get('schedule'),
      effect: (execute, label) => ctx.effect(execute, label),
    })
  }

  function normalizeWorkflows(saved) {
    return Array.isArray(saved) ? saved.filter(item => item && typeof item === 'object' && item.id).map(item => ({ ...item })) : []
  }

  let cachedStore = null
  let cachedMetaVersion = ''
  let cachedWorkflows = null

  function loadWorkflows() {
    if (!rt.hasTicketStore?.()) return []
    try {
      const store = rt.openTicketStore()
      const version = store.getMetaVersion?.() ?? ''
      if (cachedStore === store && version && cachedMetaVersion === version && cachedWorkflows !== null) {
        return cachedWorkflows
      }
      const list = normalizeWorkflows(store.getMeta(META_KEY))
      cachedStore = store
      cachedMetaVersion = store.getMetaVersion?.() ?? version
      cachedWorkflows = list
      return list
    } catch {
      return []
    }
  }

  function listWorkflows() {
    return loadWorkflows()
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map(item => ({ ...item }))
  }

  function resolveLiveSessionId(workflow) {
    const ownerLive = workflow?.ownerBotId ? rt.chatOf?.(workflow.ownerBotId) : undefined
    return ownerLive || workflow?.sessionId || ''
  }

  async function syncScheduleState(workflow, action) {
    if (!scheduleService || !workflow?.scheduleId) return
    if (hostWide(scheduleService)) {
      await scheduleService.edit({ id: workflow.scheduleId, action })
      return
    }
    if (action === 'delete') {
      const liveSessionId = resolveLiveSessionId(workflow)
      if (!liveSessionId) return
      try {
        await scheduleService.delete({ sessionId: liveSessionId, id: workflow.scheduleId })
      } catch (error) {
        if (workflow.sessionId && workflow.sessionId !== liveSessionId) {
          await scheduleService.delete({ sessionId: workflow.sessionId, id: workflow.scheduleId })
        } else {
          throw error
        }
      }
    }
  }

  async function runWorkflow(workflowId, { triggerKind = 'schedule', triggerRef = '', sessionId } = {}) {
    const workflows = loadWorkflows()
    const wf = workflows.find(item => item.id === workflowId)
    if (!wf) return { ok: false, reason: 'NOT_FOUND' }
    if (wf.status !== 'active' && triggerKind === 'schedule') {
      return { ok: false, reason: 'PAUSED' }
    }

    const now = Date.now()
    const store = rt.openTicketStore()
    if (wf.lastTicketId) {
      const prevTicket = store.get(wf.lastTicketId)
      if (prevTicket && !TERMINAL_TICKET_STATUSES.has(prevTicket.status)) {
        store.updateMeta(META_KEY, (saved) => {
          const list = normalizeWorkflows(saved)
          const item = list.find(entry => entry.id === workflowId)
          if (!item) return undefined
          item.lastRunAt = now
          item.lastRunStatus = 'skipped_active'
          if (sessionId) item.sessionId = sessionId
          item.updatedAt = now
          return list.slice(0, MAX_WORKFLOWS)
        }, now)
        return { ok: true, skipped: true, reason: 'PREVIOUS_TICKET_ACTIVE', ticketId: prevTicket.id }
      }
    }

    const ownerBotId = (wf.ownerBotId && rt.botOf?.(wf.ownerBotId) ? wf.ownerBotId : undefined)
      ?? rt.state?.mainBotIds?.[0]
    if (!ownerBotId) return { ok: false, reason: 'NO_OWNER_BOT' }

    const dateStr = new Date(now).toISOString().slice(0, 10)
    const ticket = store.create({
      title: `[定时流] ${wf.name} (${dateStr})`.slice(0, 120),
      goal: wf.goal,
      mandate: wf.mandate || DEFAULT_MANDATE,
      acceptance: wf.acceptance || '',
      ownerBotId,
      createdByBotId: ownerBotId,
      status: 'open',
      nextStep: `Execute scheduled workflow ${wf.id}`,
    })

    const effectiveRef = triggerRef || `${triggerKind}-${now}`
    const submitted = rt.ticketQueue?.submitAssignment?.({
      ticketId: ticket.id,
      priority: 'normal',
      triggerKind,
      triggerRef: `${wf.id}:${effectiveRef}`,
      prompt: `Scheduled workflow "${wf.name}" (${wf.id}) triggered.\nGoal: ${wf.goal}`,
      idempotencyKey: `workflow:${wf.id}:${effectiveRef}`,
      extraPayload: {
        requestedByBotId: ownerBotId,
        workflowId: wf.id,
        ...(wf.direction ? { profile: wf.direction } : {}),
        ...(Array.isArray(wf.skills) && wf.skills.length > 0 ? { skills: wf.skills } : {}),
      },
    })

    let updatedWf = { ...wf }
    store.updateMeta(META_KEY, (saved) => {
      const list = normalizeWorkflows(saved)
      const item = list.find(entry => entry.id === workflowId)
      if (!item) return undefined
      item.lastRunAt = now
      item.lastTicketId = ticket.id
      item.lastRunStatus = submitted?.assignment ? 'dispatched' : 'queued_ticket'
      item.runCount = (item.runCount ?? 0) + 1
      if (sessionId) item.sessionId = sessionId
      item.updatedAt = now
      updatedWf = { ...item }
      return list.slice(0, MAX_WORKFLOWS)
    }, now)

    return {
      ok: true,
      workflow: updatedWf,
      ticket,
      assignmentId: submitted?.assignment?.id ?? '',
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message') return
    if (event?.data?.source?.kind !== 'schedule') return
    const sessionId = session?.id ?? event?.sessionId
    const botId = sessionId ? rt.chatOwners?.get?.(sessionId) : undefined
    if (!botId || !rt.isMain?.(botId) || rt.botOf?.(botId)?.private === true) return

    const ids = extractWorkflowIdsFromScheduleText(textOf(event.data?.content))
    if (ids.length === 0) return

    const refBase = String(event.id ?? event.seq ?? event.time ?? Date.now())
    for (const wfId of ids) {
      const dedupKey = `${wfId}:${refBase}`
      if (inFlightTriggers.has(dedupKey)) continue
      inFlightTriggers.add(dedupKey)
      void runWorkflow(wfId, { triggerKind: 'schedule', triggerRef: refBase, sessionId })
        .catch(err => rt.warn?.('ds-bot: scheduled workflow %s trigger failed: %s', wfId, err?.message ?? err))
        .finally(() => inFlightTriggers.delete(dedupKey))
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages) || decision.messages.length === 0) {
      return decision
    }
    const sessionId = payload?.agent?.id
    const botId = sessionId ? rt.chatOwners?.get?.(sessionId) : undefined
    if (!botId || !rt.isMain?.(botId) || rt.botOf?.(botId)?.private === true) {
      return decision
    }
    if (payload?.step !== undefined && payload.step !== 1) {
      return decision
    }

    let latestUser
    for (let i = decision.messages.length - 1; i >= 0; i -= 1) {
      const msg = decision.messages[i]
      if (msg?.role === 'user' && msg?.source?.form !== 'notice') {
        latestUser = msg
        break
      }
    }
    if (latestUser?.source?.kind !== 'schedule') {
      return decision
    }

    const ids = extractWorkflowIdsFromScheduleText(textOf(latestUser.content))
    if (ids.length === 0) {
      return decision
    }

    const workflows = loadWorkflows()
    const statusLines = ids.map((wfId) => {
      const wf = workflows.find(item => item.id === wfId)
      if (!wf) return `- ${wfId}: 定时流触发已由宿主接管。`
      if (wf.status !== 'active') return `- ${wfId} (${wf.name}): 当前为 ${wf.status} 状态。`
      if (wf.lastRunStatus === 'skipped_active' && wf.lastTicketId) {
        return `- ${wfId} (${wf.name}): 上一轮工单 ${wf.lastTicketId} 仍在运行中，宿主已跳过重复派发。`
      }
      return `- ${wfId} (${wf.name}): 宿主已自动派发隔离 Worker 工单${wf.lastTicketId ? ` ${wf.lastTicketId}` : ''} 执行。`
    })

    const notice = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '## 定时工作流宿主接管通知（dsh-ctrl）',
          ...statusLines,
          '严禁重复调用 `ticket_create`、`ticket_dispatch` 或 `ctrl_workflow_schedule(action="create")`；也不要亲自执行耗时操作。请仅向用户作 1 句简明确认即可。',
        ].join('\n'),
      }],
      source: { kind: WORKFLOW_NOTICE_SOURCE_KIND, form: 'notice' },
    })

    return {
      ...decision,
      messages: [notice, ...decision.messages],
    }
  })

  rt.teamTools.push(defineTool({
    name: 'ctrl_workflow_schedule',
    description: 'Create, list, pause, resume, delete, or manually run recurring natural-language workflows that execute in isolated Worker Tickets via DSH schedule triggers.',
    parameters: {
      action: { type: 'string', required: true, enum: ACTIONS, description: 'Operation: create, list, pause, resume, delete, or run_now.' },
      id: { type: 'string', description: 'Workflow id (swf-*) for pause, resume, delete, or run_now.' },
      name: { type: 'string', description: 'Short unique workflow name (required for create).' },
      timing_kind: { type: 'string', enum: TIMING_KINDS, description: 'Schedule timing kind for create: daily, weekly, every, at, or cron.' },
      time: { type: 'string', description: 'HH:MM (24-hour) for daily or weekly timing.' },
      weekdays: { type: 'array', items: { type: 'integer' }, description: 'Weekdays 1 (Mon) .. 7 (Sun) for weekly timing.' },
      every_minutes: { type: 'integer', description: 'Interval in minutes (1..10080) for every timing.' },
      at: { type: 'string', description: 'Future ISO-8601 timestamp for one-shot "at" timing.' },
      cron: { type: 'string', description: '5-field cron expression for cron timing.' },
      time_zone: { type: 'string', description: 'IANA timezone (e.g. Asia/Shanghai).' },
      goal: { type: 'string', description: 'Detailed task objective executed by the isolated Worker on each run.' },
      mandate: { type: 'string', description: 'Authorization/budget limits for the Worker (defaults to maxSteps: 15, maxTokens: 40000).' },
      acceptance: { type: 'string', description: 'Optional deterministic acceptance checks (cmd:, file_nonempty:, artifact:).' },
      direction: { type: 'string', enum: MODEL_DIRECTIONS, description: 'Optional task direction for Worker model routing.' },
      skills: { type: 'array', items: { type: 'string' }, description: 'Optional Skill names to assemble into each Worker run.' },
    },
    output,
    async execute(args, exec) {
      await rt.load()
      const self = rt.selfOf?.(exec.agent?.id)
      const caller = rt.botOf?.(self)
      if (!caller || !rt.isMain?.(caller.id) || caller.private === true) {
        return 'Only a non-private Main Bot can manage ctrl_workflow_schedule.'
      }

      if (args.action === 'list') {
        const list = listWorkflows()
        if (list.length === 0) return 'No scheduled workflows configured.'
        return list.map(wf => [
          `- [${wf.id}] (${wf.status}) **${wf.name}** — ${wf.timingLabel}`,
          `  runs: ${wf.runCount ?? 0}${wf.lastTicketId ? `, lastTicket: ${wf.lastTicketId} (${wf.lastRunStatus})` : ''}`,
        ].join('\n')).join('\n')
      }

      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) return `Cannot modify scheduled workflows: ${readOnly}`

      if (args.action === 'create') {
        const name = String(args.name ?? '').trim().slice(0, 80)
        const goal = String(args.goal ?? '').trim().slice(0, 1000)
        if (!name || !goal) {
          return 'Both `name` and `goal` are required to create a scheduled workflow.'
        }
        let timingSpec
        try {
          timingSpec = buildScheduleSelector(args)
        } catch (error) {
          return `Invalid schedule timing: ${error.message}`
        }
        if (scheduleService === null) {
          return 'Cannot create scheduled workflow: DSH Automation schedule service is unavailable.'
        }

        const existingList = loadWorkflows()
        const norm = normalizeWorkflowKey(name)
        const dup = existingList.find(item => item.status !== 'deleted' && normalizeWorkflowKey(item.name) === norm)
        if (dup) {
          return `Scheduled workflow "${dup.name}" already exists (${dup.id}, status: ${dup.status}). Pause, resume, or delete it instead.`
        }

        const wfId = `swf-${randomUUID().slice(0, 8)}`
        const sessionId = rt.chatOf?.(caller.id) ?? exec.agent?.id
        const prompt = `[CTRL_WORKFLOW:${wfId}] ${name}: ${goal}`
        const createdSchedule = hostWide(scheduleService)
          ? await scheduleService.create({
            title: `[Workflow] ${name}`.slice(0, 120),
            prompt,
            timing: timingSpec.hostTiming,
            target: { kind: 'session', sessionId },
          })
          : await scheduleService.create(sessionId, {
            title: `[Workflow] ${name}`.slice(0, 120),
            prompt,
            ...timingSpec.legacySelector,
          })

        const now = Date.now()
        const direction = typeof args.direction === 'string' && MODEL_DIRECTIONS.includes(args.direction.trim().toLowerCase())
          ? args.direction.trim().toLowerCase()
          : ''
        const skills = Array.isArray(args.skills)
          ? [...new Set(args.skills.map(s => String(s ?? '').trim()).filter(Boolean))].slice(0, 5)
          : []

        const record = {
          id: wfId,
          name,
          goal,
          mandate: String(args.mandate ?? '').trim().slice(0, 1000) || DEFAULT_MANDATE,
          acceptance: String(args.acceptance ?? '').trim().slice(0, 1000),
          direction,
          skills,
          timingKind: String(args.timing_kind ?? '').trim().toLowerCase(),
          timingLabel: timingSpec.label,
          scheduleId: createdSchedule?.id ?? '',
          sessionId: sessionId ?? '',
          ownerBotId: caller.id,
          status: 'active',
          runCount: 0,
          lastRunAt: null,
          lastTicketId: '',
          lastRunStatus: '',
          createdAt: now,
          updatedAt: now,
        }
        let concurrentDup = null
        rt.openTicketStore().updateMeta(META_KEY, (saved) => {
          const list = normalizeWorkflows(saved)
          const dupNow = list.find(item => item.status !== 'deleted' && normalizeWorkflowKey(item.name) === norm)
          if (dupNow) {
            concurrentDup = dupNow
            return undefined
          }
          list.push(record)
          return list.slice(0, MAX_WORKFLOWS)
        }, now)
        if (concurrentDup) {
          try { await syncScheduleState(record, 'delete') } catch {}
          return `Scheduled workflow "${concurrentDup.name}" already exists (${concurrentDup.id}, status: ${concurrentDup.status}). Pause, resume, or delete it instead.`
        }
        return `Created scheduled workflow ${record.id} ("${record.name}", ${record.timingLabel}, scheduleId: ${record.scheduleId || 'none'}).`
      }

      const id = String(args.id ?? '').trim()
      if (!id) return `Workflow \`id\` is required for action "${args.action}".`
      const workflows = loadWorkflows()
      const idx = workflows.findIndex(item => item.id === id)
      if (idx === -1) return `Scheduled workflow not found: ${id}`
      const wf = workflows[idx]

      if (args.action === 'run_now') {
        const res = await runWorkflow(wf.id, { triggerKind: 'manual', triggerRef: `manual-${Date.now()}` })
        if (!res.ok) return `Could not run workflow ${wf.id}: ${res.reason}`
        if (res.skipped) return `Skipped workflow ${wf.id}: previous Ticket ${res.ticketId} is still active.`
        return `Dispatched scheduled workflow ${wf.id} -> Ticket ${res.ticket.id} (assignment ${res.assignmentId}).`
      }

      if (args.action === 'pause' || args.action === 'resume') {
        const nextStatus = args.action === 'pause' ? 'paused' : 'active'
        try {
          await syncScheduleState(wf, args.action)
        } catch (error) {
          rt.warn?.('ds-bot: syncing schedule %s (%s) failed: %s', wf.id, args.action, error?.message ?? error)
        }
        const now = Date.now()
        const liveSession = resolveLiveSessionId(wf)
        let savedWf = wf
        rt.openTicketStore().updateMeta(META_KEY, (saved) => {
          const list = normalizeWorkflows(saved)
          const item = list.find(entry => entry.id === id)
          if (!item) return undefined
          item.status = nextStatus
          if (liveSession) item.sessionId = liveSession
          item.updatedAt = now
          savedWf = { ...item }
          return list.slice(0, MAX_WORKFLOWS)
        }, now)
        return `Scheduled workflow ${savedWf.id} ("${savedWf.name}") is now ${nextStatus}.`
      }

      if (args.action === 'delete') {
        try {
          await syncScheduleState(wf, 'delete')
        } catch (error) {
          rt.warn?.('ds-bot: deleting schedule %s failed: %s', wf.id, error?.message ?? error)
        }
        const now = Date.now()
        let deletedName = wf.name
        rt.openTicketStore().updateMeta(META_KEY, (saved) => {
          const list = normalizeWorkflows(saved)
          const at = list.findIndex(entry => entry.id === id)
          if (at === -1) return undefined
          deletedName = list[at].name
          list.splice(at, 1)
          return list.slice(0, MAX_WORKFLOWS)
        }, now)
        return `Deleted scheduled workflow ${wf.id} ("${deletedName}").`
      }

      return `Unknown action "${args.action}". Use one of: ${ACTIONS.join(', ')}.`
    },
  }))

  rt.scheduledWorkflows = {
    listWorkflows,
    runWorkflow,
  }
}
