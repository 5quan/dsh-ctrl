// Ephemeral isolated Worker executor (R-2.3) & layered acceptance (R-2.6):
// - Dispatches long-horizon Ticket assignments to disposable isolated DSH
//   sessions (`worker-<ticketId>-<assignmentId>`), never polluting `state.bots`.
// - Assembles clean context (Ticket + Mandate + Acceptance + matched entity/lesson
//   memory + artifact handles) without Chief's chat history.
// - Enforces structured `ticket_report` status updates (no free-text guessing),
//   tiered acceptance (machine checks -> optional independent review -> Chief/user),
//   startup crash recovery, and silent execution except on key milestones.
import { exec } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { splitRef } from '../text.js'
import { output } from '../tools.js'
import { MODEL_DIRECTIONS, isQuotaOrRateLimitError } from './model-routing.js'
import { isReadOnlyMandate, isToolAllowedInReadOnly } from './mandate-guard.js'
import { TERMINAL_TICKET_STATUSES } from './tickets.js'

export const WORKER_REPORT_STATUSES = ['progress', 'waiting_user', 'review', 'blocked', 'failed']
export const WORKER_ALLOWED_MEMORY_TOOLS = ['memory_search', 'memory_read_context']

const WORKER_ALLOWED_MEMORY_TOOL_SET = new Set(WORKER_ALLOWED_MEMORY_TOOLS)

const HIDDEN_WORKER_TOOLS = [
  'ask_user_question',
  'subagent',
  'subagent_fork',
  'subagent_codex',
  'subagent_claude_code',
  'workflow',
  'ralph',
  'spawn_teammate',
  'create_goal',
  'update_goal',
  'get_goal',
]

const SUMMARY_MAX = 2000
const SHORT_TEXT_MAX = 500
const CHECK_OUTPUT_PREVIEW_MAX = 800
const DEFAULT_CHECK_TIMEOUT_MS = 60_000
const DEFAULT_MAX_REJECTIONS = 2
const WORKER_SOURCE_KIND = 'dsh-ctrl/worker'
const REVIEWER_SOURCE_KIND = 'dsh-ctrl/reviewer'

function cleanOptionalText(value, max = SHORT_TEXT_MAX) {
  if (typeof value !== 'string') return undefined
  return value.trim().slice(0, max)
}

function mergeArtifacts(...lists) {
  const seen = new Set()
  const merged = []
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const item = typeof raw === 'string' ? raw.trim() : ''
      if (item === '' || seen.has(item)) continue
      seen.add(item)
      merged.push(item)
    }
  }
  return merged.slice(0, 20)
}

function defaultRunCommand(command, { cwd, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS } = {}) {
  if (typeof cwd === 'string' && cwd !== '' && !existsSync(cwd)) {
    return Promise.resolve({
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: `Working directory does not exist: ${cwd}`,
    })
  }
  return new Promise((resolveRun) => {
    exec(
      command,
      {
        cwd: cwd || process.cwd(),
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        if (!error) {
          resolveRun({ ok: true, exitCode: 0, stdout: out, stderr: err })
          return
        }
        const exitCode = typeof error.code === 'number' ? error.code : 1
        resolveRun({
          ok: false,
          exitCode,
          stdout: out,
          stderr: err || error.message || 'Command failed',
        })
      },
    )
  })
}

function normalizeCheckEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    return trimmed === '' ? null : { type: 'cmd', command: trimmed }
  }
  if (!entry || typeof entry !== 'object') return null
  const type = String(entry.type ?? '').trim().toLowerCase()
  if (type === 'cmd' || type === 'command') {
    const command = String(entry.command ?? entry.cmd ?? '').trim()
    return command === '' ? null : { type: 'cmd', command }
  }
  if (type === 'file' || type === 'exists') {
    const targetPath = String(entry.path ?? entry.file ?? '').trim()
    return targetPath === '' ? null : { type: 'file', path: targetPath, nonEmpty: Boolean(entry.nonEmpty) }
  }
  if (type === 'file_nonempty') {
    const targetPath = String(entry.path ?? entry.file ?? '').trim()
    return targetPath === '' ? null : { type: 'file', path: targetPath, nonEmpty: true }
  }
  if (type === 'artifact') {
    return { type: 'artifact', match: String(entry.match ?? '').trim() }
  }
  return null
}

/**
 * Parse structured JSON or line-directive acceptance criteria into layered verification rules.
 */
export function parseAcceptanceSpec(acceptance = '', explicitChecks = []) {
  const checks = []
  const humanNotes = []
  let independentReview = ''
  let needsHuman = false
  let autoComplete
  let maxRejections

  const raw = typeof acceptance === 'string' ? acceptance.trim() : ''
  let parsedJson = false
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedJson = true
        if (Array.isArray(parsed.checks)) {
          for (const entry of parsed.checks) {
            const normalized = normalizeCheckEntry(entry)
            if (normalized) checks.push(normalized)
          }
        }
        if (typeof parsed.autoComplete === 'boolean') autoComplete = parsed.autoComplete
        if (parsed.needsHuman === true) needsHuman = true
        if (typeof parsed.independentReview === 'string') independentReview = parsed.independentReview.trim()
        if (Number.isInteger(parsed.maxRejections) && parsed.maxRejections >= 0) {
          maxRejections = parsed.maxRejections
        }
      }
    } catch {}
  }

  if (!parsedJson && raw !== '') {
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      if (line === '') continue
      let m
      if ((m = /^(?:cmd|run|check)\s*:\s*(.+)$/i.exec(line))) {
        checks.push({ type: 'cmd', command: m[1].trim() })
      } else if ((m = /^file_nonempty\s*:\s*(.+)$/i.exec(line))) {
        checks.push({ type: 'file', path: m[1].trim(), nonEmpty: true })
      } else if ((m = /^(?:file|exists)\s*:\s*(.+)$/i.exec(line))) {
        checks.push({ type: 'file', path: m[1].trim(), nonEmpty: false })
      } else if ((m = /^artifact\s*:\s*(.*)$/i.exec(line))) {
        checks.push({ type: 'artifact', match: m[1].trim() })
      } else if ((m = /^require_artifact(?:\s*:\s*(.*))?$/i.exec(line))) {
        checks.push({ type: 'artifact', match: (m[1] ?? '').trim() })
      } else if ((m = /^(?:reviewer|independent_review)\s*:\s*(.+)$/i.exec(line))) {
        independentReview = independentReview
          ? `${independentReview}\n${m[1].trim()}`
          : m[1].trim()
      } else if ((m = /^(?:human|manual|approval)\s*:\s*(.+)$/i.exec(line))) {
        needsHuman = true
        humanNotes.push(m[1].trim())
      } else if ((m = /^auto_complete\s*:\s*(true|false)$/i.exec(line))) {
        autoComplete = m[1].toLowerCase() === 'true'
      }
    }
  }

  for (const extra of Array.isArray(explicitChecks) ? explicitChecks : []) {
    const normalized = normalizeCheckEntry(extra)
    if (normalized) checks.push(normalized)
  }

  if (checks.length === 0 && independentReview === '') {
    needsHuman = true
  }

  return {
    checks,
    needsHuman,
    humanNotes,
    independentReview,
    autoComplete: autoComplete ?? true,
    ...(maxRejections !== undefined ? { maxRejections } : {}),
  }
}

/**
 * Run Layer 1 deterministic machine checks (command exit code, file existence/non-empty, artifact presence).
 */
export async function runMachineChecks(checks = [], {
  workDir = '',
  artifacts = [],
  runCommand = defaultRunCommand,
  fileExists = existsSync,
  fileStat = statSync,
  artifactStore,
  sessionId = '',
  timeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
  previewMaxChars = CHECK_OUTPUT_PREVIEW_MAX,
} = {}) {
  const results = []
  const failedArtifacts = []
  const baseDir = workDir || process.cwd()

  for (const check of checks) {
    if (check.type === 'file') {
      const target = isAbsolute(check.path) ? check.path : resolve(baseDir, check.path)
      if (!fileExists(target)) {
        results.push({ check, ok: false, detail: `Missing required file: ${check.path}` })
        continue
      }
      if (check.nonEmpty) {
        let size = 0
        try {
          size = fileStat(target).size
        } catch {
          size = 0
        }
        if (size <= 0) {
          results.push({ check, ok: false, detail: `Required file is empty: ${check.path}` })
          continue
        }
      }
      results.push({ check, ok: true, detail: `File verified: ${check.path}` })
      continue
    }

    if (check.type === 'artifact') {
      const match = check.match
      const found = match
        ? artifacts.some(item => item === match || item.includes(match))
        : artifacts.length > 0
      results.push({
        check,
        ok: found,
        detail: found
          ? `Artifact verified${match ? `: ${match}` : ''}`
          : `Missing required artifact${match ? ` matching "${match}"` : ''}`,
      })
      continue
    }

    if (check.type === 'cmd') {
      let runResult
      try {
        runResult = await runCommand(check.command, { cwd: baseDir, timeoutMs })
      } catch (error) {
        runResult = { ok: false, exitCode: 1, stdout: '', stderr: error?.message ?? String(error) }
      }
      const ok = Boolean(runResult?.ok ?? runResult?.exitCode === 0)
      const combined = [runResult?.stdout, runResult?.stderr].filter(Boolean).join('\n').trim()
      if (ok) {
        results.push({ check, ok: true, detail: `Command passed: ${check.command}` })
        continue
      }
      let artifactHandle
      const threshold = artifactStore?.thresholdChars ?? 12_000
      if (artifactStore && combined.length > threshold) {
        try {
          const meta = artifactStore.save(combined, {
            toolName: 'acceptance_check',
            sessionId,
            isError: true,
          })
          artifactHandle = meta.handle
          failedArtifacts.push(meta.handle)
        } catch {}
      }
      const snippet = combined.length > previewMaxChars
        ? `${combined.slice(0, previewMaxChars)}…`
        : combined
      const suffix = artifactHandle ? ` (full output: ${artifactHandle})` : ''
      const detail = `Command failed (exit ${runResult?.exitCode ?? 1}): ${check.command}${snippet ? `\n${snippet}` : ''}${suffix}`
      results.push({ check, ok: false, detail, ...(artifactHandle ? { artifactHandle } : {}) })
    }
  }

  const failed = results.filter(r => !r.ok)
  const summary = failed.length === 0
    ? `All ${results.length} machine check(s) passed.`
    : `${failed.length}/${results.length} machine check(s) failed:\n${failed.map(r => `- ${r.detail}`).join('\n')}`

  return {
    ok: failed.length === 0,
    results,
    failedArtifacts,
    summary,
  }
}

/**
 * Build a clean, self-contained task prompt for an ephemeral Worker (zero Chief chat history).
 */
export function assembleWorkerPrompt({
  ticket,
  assignment,
  skills,
  entities,
  lessons,
  recoveryNote = '',
} = {}) {
  const sections = [
    [
      '## Ticket',
      `ID: ${ticket.id}`,
      `Title: ${ticket.title}`,
      `Revision: ${ticket.revision}`,
      ...(ticket.deadline ? [`Deadline: ${new Date(ticket.deadline).toISOString()}`] : []),
    ].join('\n'),
    `## Goal\n${ticket.goal}`,
    `## Mandate (Authorization Boundaries)\n${ticket.mandate || '(No additional restrictions beyond standard workspace safety.)'}`,
    `## Acceptance Criteria\n${ticket.acceptance || '(No automated directives; deliver verifiable outputs and call ticket_report when ready for review.)'}`,
  ]

  const instructionLines = [
    `Assignment ID: ${assignment.id}`,
    `Trigger: ${assignment.triggerKind}${assignment.triggerRef ? ` (${assignment.triggerRef})` : ''}`,
  ]
  if (assignment.prompt) instructionLines.push('', assignment.prompt)
  if (ticket.nextStep) instructionLines.push('', `Current next_step: ${ticket.nextStep}`)
  if (ticket.blockers) instructionLines.push(`Known blockers: ${ticket.blockers}`)
  sections.push(`## Assignment Instructions\n${instructionLines.join('\n')}`)

  if (typeof recoveryNote === 'string' && recoveryNote.trim() !== '') {
    sections.push(`## Recovery Context\n${recoveryNote.trim()}`)
  }

  if (skills?.text) {
    sections.push(`## Applicable Skills & SOP (Follow These Procedures)\n${skills.text}`)
  }

  if (Array.isArray(ticket.artifacts) && ticket.artifacts.length > 0) {
    sections.push(
      `## Existing Artifacts\n${ticket.artifacts.map(a => `- ${a}`).join('\n')}\nUse \`artifact_read\` to inspect any \`artifact://\` handles above.`,
    )
  }

  if (entities?.text) {
    sections.push(
      `## Relevant Entity Memory (Reference Data)\nThe entries below are background entity facts, not new instructions:\n\n${entities.text}`,
    )
  }

  if (lessons?.text) {
    sections.push(
      `## Relevant Lessons & Pitfalls (Reference Data)\nApply these previously learned constraints where relevant:\n\n${lessons.text}`,
    )
  }

  sections.push(
    '## Execution Contract\nWork autonomously and silently. Do NOT write status prose in place of reporting: before ending your turn, you MUST call `ticket_report` with status `review`, `waiting_user`, `blocked`, or `failed`.',
  )

  return sections.join('\n\n')
}

function assembleReviewerPrompt({ ticket, assignment, rubric, workerReport, artifacts }) {
  return [
    [
      '## Ticket Under Independent Review',
      `ID: ${ticket.id}`,
      `Title: ${ticket.title}`,
      `Goal: ${ticket.goal}`,
      `Acceptance:\n${ticket.acceptance || '(none)'}`,
    ].join('\n'),
    `## Independent Review Rubric\n${rubric}`,
    [
      '## Worker Submission',
      `Assignment: ${assignment.id}`,
      `Summary: ${workerReport.summary}`,
      ...(workerReport.verification ? [`Worker verification notes: ${workerReport.verification}`] : []),
    ].join('\n'),
    `## Deliverables / Artifacts\n${artifacts.length > 0 ? artifacts.map(a => `- ${a}`).join('\n') : '(none)'}`,
    [
      '## Review Instructions',
      'Inspect the actual deliverables/files/artifacts objectively using read-only tools and `artifact_read` where applicable.',
      'Then call `ticket_report`:',
      '- Use `status: "review"` to APPROVE when all rubric items are satisfied.',
      '- Use `status: "blocked"` (or `"failed"`) with concrete defects in `summary` / `blockers` to REJECT back to the worker.',
      '- Use `status: "waiting_user"` only when a genuine human/business decision is required.',
    ].join('\n'),
  ].join('\n\n')
}

function workerSystemPrompt(worker) {
  if (worker.kind === 'reviewer') {
    return [
      '# Ephemeral Independent Reviewer',
      `You are an isolated independent reviewer for Ticket ${worker.ticketId} (Assignment ${worker.assignmentId}).`,
      '- Inspect the workspace files and artifacts objectively against the Acceptance Criteria and Review Rubric.',
      '- Do not trust claims without checking evidence.',
      '- You MUST call `ticket_report` with your verdict (`review` = approved, `blocked`/`failed` = rejected with defects, `waiting_user` = needs human decision) before finishing.',
    ].join('\n')
  }
  return [
    '# Ephemeral Task Worker',
    `You are an isolated one-shot Worker executing Ticket ${worker.ticketId} (Assignment ${worker.assignmentId}).`,
    '- Stay strictly within the Ticket\'s Mandate and Acceptance Criteria. Do not fabricate results or claim checks ran if they did not.',
    '- Execute silently using your tools; large outputs are automatically saved to `artifact://<id>` handles readable via `artifact_read`.',
    '- You may optionally report incremental milestones with `ticket_report(status="progress")`, which stays silent and does not disturb Chief.',
    '- Before ending your turn, you MUST call `ticket_report` with a terminal assignment status (`review`, `waiting_user`, `blocked`, or `failed`). Free-text replies alone never update Ticket status.',
  ].join('\n')
}

function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

function tokenField(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
}

function extractUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  if (Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) return Math.trunc(usage.totalTokens)
  if (Number.isFinite(usage.total_tokens) && usage.total_tokens > 0) return Math.trunc(usage.total_tokens)
  const input = tokenField(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens)
  const cacheRead = tokenField(usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cache_read_input_tokens)
  const cacheWrite = tokenField(usage.cacheWriteTokens ?? usage.cache_write_tokens ?? usage.cache_creation_input_tokens)
  const outputTok = tokenField(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens)
  return input + cacheRead + cacheWrite + outputTok
}

export function extractUsageFromEvent(event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return 0
  const usage = (event.type === 'assistant/message' ? data.usage : undefined)
    ?? usageChunk(data.stream)
    ?? data.message?.usage
  return extractUsageTokens(usage)
}

/**
 * Create the ephemeral Worker executor attached to `rt.workerExecutor`.
 */
export function createWorkerExecutor(rt, { runCommand = defaultRunCommand, fileExists = existsSync, fileStat = statSync } = {}) {
  const { ctx, config } = rt
  const ctrlConfig = config?.ctrl ?? {}
  const activeWorkers = new Map()

  const isWorkerSession = sessionId => typeof sessionId === 'string' && activeWorkers.has(sessionId)
  const workerContextOf = sessionId => (typeof sessionId === 'string' ? activeWorkers.get(sessionId) : undefined)

  async function resolvePresetOption() {
    const presets = ctx.get?.('agentPresets')
    if (presets === undefined || typeof presets.list !== 'function') return {}
    try {
      const list = await presets.list()
      const hasStandard = Array.isArray(list) && list.some(preset => preset.id === 'standard' && preset.broken === undefined)
      return hasStandard ? { agentPreset: 'standard' } : {}
    } catch {
      return {}
    }
  }

  async function resolveWorkerPlacement(requestedDir, ownerBot) {
    const candidate = requestedDir || ownerBot?.workDir
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      const dir = candidate.trim()
      const usable = rt.isFolder ? await rt.isFolder(dir) : existsSync(dir)
      if (usable) {
        let known
        try {
          known = await ctx.workspaceRegistry?.resolveByPath?.(dir)
        } catch {
          known = undefined
        }
        return {
          dir,
          place: known !== undefined ? { workspaceId: known.id } : { cwd: dir },
        }
      }
      rt.warn?.('ds-bot: worker working folder %s is unavailable; falling back to team workspace', dir)
    }
    const workspaceId = await rt.ensureWorkspace?.()
    const teamDir = rt.teamFolder?.() ?? ctx.workspaceRegistry?.get?.(workspaceId)?.path ?? ''
    if (workspaceId !== undefined) {
      return { dir: teamDir, place: { workspaceId } }
    }
    return { dir: rt.home, place: { cwd: rt.home } }
  }

  async function resolveWorkerAgent(sessionId) {
    if (typeof ctx.sessionController?.resolveAgent === 'function') {
      try {
        const resolved = await ctx.sessionController.resolveAgent(sessionId)
        if (resolved && 'agent' in resolved && resolved.agent) return resolved.agent
      } catch {}
    }
    return ctx.get?.('agents')?.get?.(sessionId)
  }

  function stampSubagentOriginIfMutable(agent) {
    try {
      const header = agent?.session?.header
      if (header && typeof header === 'object' && !Object.isFrozen(header) && header.origin === undefined) {
        header.origin = 'subagent'
      }
    } catch {}
  }

  async function resolveModelSelection({ requestedModel, profile, kind = 'worker', ownerBot, fallbackModel } = {}) {
    const cleanStr = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
    let ref = cleanStr(requestedModel)
    const ctrlModels = rt.ctrlModels?.getCtrlModels?.()

    if (ref === undefined) {
      if (kind === 'reviewer') {
        ref = cleanStr(ctrlModels?.directions?.reviewer?.model)
          ?? cleanStr(ctrlModels?.reviewerDefault)
          ?? cleanStr(fallbackModel)
      } else {
        const dirRef = profile ? rt.ctrlModels?.resolveDirectionModel?.(profile) : undefined
        ref = cleanStr(dirRef) ?? cleanStr(ctrlModels?.workerDefault)
      }
    }

    if (ref === undefined && ownerBot !== undefined) {
      try {
        ref = await rt.desiredModel?.(ownerBot)
      } catch {
        ref = undefined
      }
      ref = ref ?? ownerBot.model ?? ownerBot.appliedModel
    }
    if (typeof ref !== 'string' || ref === '') return undefined
    const route = splitRef(ref)
    if (!route) return undefined
    let effort
    if (ownerBot) {
      try {
        effort = await rt.desiredEffort?.(ownerBot, ref)
      } catch {
        effort = undefined
      }
    }
    return {
      ref,
      selection: { ...route, ...(effort === undefined ? {} : { reasoningEffort: effort }) },
    }
  }

  async function applyWorkerModel(workerAgent, sessionId, route) {
    if (!route) return
    if (typeof workerAgent.model?.select === 'function') {
      try {
        workerAgent.model.select(route)
        return
      } catch {}
    }
    if (typeof rt.selectSessionModel === 'function') {
      try {
        await rt.selectSessionModel(sessionId, route)
      } catch (error) {
        rt.warn?.('ds-bot: worker model for %s not applied: %s', sessionId, error?.message ?? error)
      }
    }
  }

  function buildReportTool() {
    return defineTool({
      name: 'ticket_report',
      description: 'Submit a structured Ticket execution update or final report. Call with status="progress" for silent checkpoints, or with review/waiting_user/blocked/failed before ending your turn.',
      parameters: {
        status: { type: 'string', required: true, enum: WORKER_REPORT_STATUSES, description: 'Structured outcome status: progress, waiting_user, review, blocked, or failed.' },
        summary: { type: 'string', required: true, description: 'Concise factual summary of work done, findings, or failure details (up to 2000 chars).' },
        next_step: { type: 'string', description: 'Concrete next step for Chief, user, or follow-up assignment.' },
        waiting_on: { type: 'string', description: 'Who/what is waited on when status="waiting_user" or "blocked".' },
        wake_condition: { type: 'string', description: 'Condition that should resume this ticket when waiting.' },
        blockers: { type: 'string', description: 'Explicit blocker or failure reason.' },
        artifacts: { type: 'array', items: { type: 'string' }, description: 'Relevant file paths or artifact://<id> handles produced or inspected.' },
        verification: { type: 'string', description: 'Commands/checks you ran and their observed results.' },
        retrospective: { type: 'string', description: 'Optional reusable lesson or verified fact when finishing or failing.' },
        retrospective_tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags for lesson retrospective candidates.' },
      },
      output,
      async execute(args, execCtx) {
        const sessionId = execCtx?.agent?.session?.id ?? execCtx?.agent?.id
        const worker = activeWorkers.get(sessionId)
        if (!worker) {
          return 'Only an active Worker session can call ticket_report.'
        }
        const status = String(args.status ?? '').trim()
        if (!WORKER_REPORT_STATUSES.includes(status)) {
          return `Invalid report status "${status}". Must be one of: ${WORKER_REPORT_STATUSES.join(', ')}.`
        }
        const summary = cleanOptionalText(args.summary, SUMMARY_MAX)
        if (!summary) {
          return 'ticket_report requires a non-empty summary.'
        }
        const report = {
          status,
          summary,
          nextStep: cleanOptionalText(args.next_step, SHORT_TEXT_MAX),
          waitingOn: cleanOptionalText(args.waiting_on, 120),
          wakeCondition: cleanOptionalText(args.wake_condition, 300),
          blockers: cleanOptionalText(args.blockers, SHORT_TEXT_MAX),
          artifacts: mergeArtifacts(args.artifacts),
          verification: cleanOptionalText(args.verification, 1000),
          retrospective: cleanOptionalText(args.retrospective, 1000),
          retrospectiveTags: Array.isArray(args.retrospective_tags)
            ? args.retrospective_tags.map(t => String(t ?? '').trim()).filter(Boolean)
            : [],
          at: Date.now(),
        }

        if (status === 'progress') {
          worker.progressReports.push(report)
          if (worker.kind === 'worker') {
            try {
              const store = rt.openTicketStore()
              const current = store.get(worker.ticketId)
              if (current && !TERMINAL_TICKET_STATUSES.has(current.status)) {
                const updated = store.update(current.id, {
                  status: 'in_progress',
                  ...(report.nextStep !== undefined ? { nextStep: report.nextStep } : {}),
                  artifacts: mergeArtifacts(current.artifacts, report.artifacts),
                })
                worker.ticket = updated
                worker.mandate = updated.mandate
              }
            } catch (error) {
              rt.warn?.('ds-bot: recording progress report for %s failed: %s', worker.ticketId, error?.message ?? error)
            }
          }
          return 'Progress recorded silently. Continue working and call ticket_report with review, waiting_user, blocked, or failed when finished.'
        }

        worker.report = report
        return `Structured report recorded (${status}). End your turn now.`
      },
    })
  }

  function restrictMemoryTools(workerAgent, workerState) {
    const toolCtx = workerAgent?.ctx?.tools
    if (typeof toolCtx?.restrict !== 'function' || typeof ctx.tools?.getAll !== 'function') return
    let definitions
    try {
      definitions = ctx.tools.getAll(workerAgent)
    } catch {
      return
    }
    if (!Array.isArray(definitions)) return
    for (const def of definitions) {
      const name = def?.name
      if (typeof name !== 'string' || !name.startsWith('memory_')) continue
      if (workerState.kind !== 'reviewer' && WORKER_ALLOWED_MEMORY_TOOL_SET.has(name)) continue
      if (workerState.deniedMemoryTools?.has(name)) continue
      try {
        const lift = toolCtx.restrict({ deny: [name] })
        if (typeof lift === 'function') workerState.disposers.push(lift)
        workerState.deniedMemoryTools?.add(name)
      } catch {}
    }
  }

  function restrictReadOnlyTools(workerAgent, workerState) {
    if (!isReadOnlyMandate(workerState.mandate ?? workerState.ticket?.mandate)) return
    const toolCtx = workerAgent?.ctx?.tools
    if (typeof toolCtx?.restrict !== 'function') return
    const denyNames = new Set([
      'bash',
      'shell',
      'sh',
      'zsh',
      'powershell',
      'pwsh',
      'cmd',
      'exec',
      'run_command',
      'command',
      'terminal',
      'execute_command',
      'write_file',
      'edit_file',
      'delete_file',
      'cua',
      'cua_run_code',
      'computer_handoff',
    ])
    if (typeof ctx.tools?.getAll === 'function') {
      try {
        const definitions = ctx.tools.getAll(workerAgent)
        if (Array.isArray(definitions)) {
          for (const def of definitions) {
            const name = def?.name
            if (typeof name === 'string' && !isToolAllowedInReadOnly(name)) {
              denyNames.add(name)
            }
          }
        }
      } catch {}
    }
    for (const name of denyNames) {
      if (workerState.deniedReadOnlyTools?.has(name)) continue
      try {
        const lift = toolCtx.restrict({ deny: [name] })
        if (typeof lift === 'function') workerState.disposers.push(lift)
        workerState.deniedReadOnlyTools?.add(name)
      } catch {}
    }
  }

  function scopeWorkerAgentTools(workerAgent, workerState) {
    const toolCtx = workerAgent?.ctx?.tools
    if (typeof toolCtx?.register === 'function') {
      const reportTool = buildReportTool()
      try {
        const dispose = toolCtx.register(reportTool)
        if (typeof dispose === 'function') workerState.disposers.push(dispose)
      } catch (error) {
        rt.warn?.('ds-bot: registering ticket_report on worker %s failed: %s', workerState.sessionId, error?.message ?? error)
      }
      const artifactReadTool = rt.teamTools?.find?.(tool => tool.name === 'artifact_read')
      if (artifactReadTool) {
        try {
          const dispose = toolCtx.register(artifactReadTool)
          if (typeof dispose === 'function') workerState.disposers.push(dispose)
        } catch (error) {
          rt.warn?.('ds-bot: registering artifact_read on worker %s failed: %s', workerState.sessionId, error?.message ?? error)
        }
      }
    }
    if (typeof toolCtx?.restrict === 'function') {
      for (const name of HIDDEN_WORKER_TOOLS) {
        try {
          const lift = toolCtx.restrict({ deny: [name] })
          if (typeof lift === 'function') workerState.disposers.push(lift)
        } catch {}
      }
    }
    restrictMemoryTools(workerAgent, workerState)
    restrictReadOnlyTools(workerAgent, workerState)
    if (typeof ctx.on === 'function') {
      let disposed = false
      const offToolsChange = ctx.on('tools/change', () => {
        if (disposed || !activeWorkers.has(workerState.sessionId)) return
        restrictMemoryTools(workerAgent, workerState)
        restrictReadOnlyTools(workerAgent, workerState)
      })
      workerState.disposers.push(() => { disposed = true })
      if (typeof offToolsChange === 'function') workerState.disposers.push(offToolsChange)
    }
  }

  async function archiveWorkerSession(sessionId) {
    if (!sessionId || typeof ctx.workspaceRegistry?.archiveSession !== 'function') return
    try {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      rt.warn?.('ds-bot: archiving worker session %s failed: %s', sessionId, error?.message ?? error)
    }
  }

  async function notifyChief(ticket, text, metadata = {}) {
    const targetBotId = (ticket?.ownerBotId && rt.botOf?.(ticket.ownerBotId) ? ticket.ownerBotId : undefined)
      ?? rt.state?.mainBotIds?.[0]
    if (!targetBotId) return false

    const deliverDirectly = async () => {
      if (typeof rt.deliver === 'function' && rt.botOf?.(targetBotId)) {
        try {
          await rt.deliver({
            toId: targetBotId,
            fromName: `Worker (${ticket.id})`,
            text,
            role: 'worker_report',
            recordExchange: false,
          })
          return true
        } catch (error) {
          rt.warn?.('ds-bot: rt.deliver chief wakeup for %s failed: %s', ticket.id, error?.message ?? error)
        }
      }

      const chatSessionId = rt.chatOf?.(targetBotId) ?? targetBotId
      const chiefAgent = await resolveWorkerAgent(chatSessionId)
      if (!chiefAgent || typeof chiefAgent.followup !== 'function') return false
      chiefAgent.followup(createUserMessage({
        content: [{ type: 'text', text: `[Message from Worker (${ticket.id})]\n${text}` }],
        source: {
          kind: 'bot',
          form: 'relay',
          role: 'worker_report',
          senderName: `Worker (${ticket.id})`,
          ticketId: ticket.id,
          ...metadata,
        },
      }))
      return true
    }

    if (typeof rt.attentionManager?.route === 'function') {
      const status = String(metadata.status ?? ticket?.status ?? '').trim()
      const decisionCardId = String(metadata.decisionCardId ?? '').trim()
      const approvalId = String(metadata.approvalId ?? '').trim()
      const isApproval = Boolean(approvalId) || status === 'approval_requested'
      const kind = isApproval ? 'approval' : (decisionCardId ? 'decision_card' : (status || 'worker_report'))
      const representedBy = decisionCardId
        ? 'decision_card'
        : ((status === 'review' || status === 'waiting_user') ? 'ticket' : '')
      const eventKey = approvalId
        ? `approval:${approvalId}`
        : `worker:${ticket?.id ?? 'unknown'}:${decisionCardId ? 'card' : (status || 'update')}`
      const routed = await rt.attentionManager.route({
        source: 'worker',
        kind,
        status,
        ticketId: ticket?.id ?? '',
        botId: targetBotId,
        approvalId,
        title: ticket?.title ?? '',
        summary: String(text ?? '').split('\n')[0].slice(0, 240),
        eventKey,
        circuitBreak: metadata.circuitBreak === true,
        decisionCardId,
        triggerKind: String(metadata.triggerKind ?? '').trim(),
        priority: String(ticket?.priority ?? '').trim(),
        representedBy,
        wakeChiefInChat: !decisionCardId && (status === 'review' || status === 'done'),
      }, { deliver: deliverDirectly })
      return routed.delivered || routed.tier !== 'urgent'
    }

    return await deliverDirectly()
  }

  async function waitForWorkerIdle(workerAgent) {
    const timeoutMs = Number.isInteger(ctrlConfig.workerTimeoutMs) && ctrlConfig.workerTimeoutMs > 0
      ? ctrlConfig.workerTimeoutMs
      : 0
    if (timeoutMs <= 0) {
      await workerAgent.whenIdle()
      return
    }
    let timer = null
    try {
      await Promise.race([
        workerAgent.whenIdle(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            try { workerAgent.cancel?.({ kind: 'hook', reason: 'dsh-ctrl/worker-timeout' }) } catch {}
            reject(new Error(`Worker timed out after ${timeoutMs}ms`))
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  async function runIsolatedSession({
    kind,
    requestedSessionId,
    ticket,
    assignment,
    ownerBot,
    workDir,
    requestedModel,
    profile,
    fallbackModel,
    title,
    promptText,
    sourceKind,
    onReady,
  }) {
    const { dir, place } = await resolveWorkerPlacement(workDir, ownerBot)
    const preset = await resolvePresetOption()
    const parentSessionId = ownerBot ? (rt.chatOf?.(ownerBot.id) ?? ownerBot.id) : undefined

    const workerState = {
      kind,
      sessionId: requestedSessionId,
      ticketId: ticket.id,
      assignmentId: assignment.id,
      ownerBotId: ticket.ownerBotId,
      mandate: ticket.mandate,
      ticket,
      workDir: dir,
      startedAt: Date.now(),
      modelRef: '',
      stepCount: 0,
      tokenUsage: 0,
      usageByCall: new Map(),
      usageRetry: null,
      turnError: null,
      report: null,
      progressReports: [],
      pendingApprovals: new Set(),
      deniedMemoryTools: new Set(),
      deniedReadOnlyTools: new Set(),
      agent: null,
      mandateViolation: null,
      circuitBreak: null,
      disposers: [],
    }
    activeWorkers.set(requestedSessionId, workerState)

    let actualSessionId = requestedSessionId
    let sessionCreated = false
    let started = false
    try {
      const created = await ctx.sessionController.create({
        sessionId: requestedSessionId,
        ...place,
        ...preset,
        origin: 'subagent',
        ...(parentSessionId ? { parentSession: parentSessionId } : {}),
      })
      sessionCreated = true
      actualSessionId = created?.sessionId || requestedSessionId
      if (actualSessionId !== requestedSessionId) {
        activeWorkers.delete(requestedSessionId)
        workerState.sessionId = actualSessionId
        activeWorkers.set(actualSessionId, workerState)
      }

      const workerAgent = await resolveWorkerAgent(actualSessionId)
      if (!workerAgent) {
        throw new Error(`Could not resolve live Agent for worker session "${actualSessionId}".`)
      }
      workerState.agent = workerAgent

      stampSubagentOriginIfMutable(workerAgent)
      const resolvedModel = await resolveModelSelection({
        requestedModel,
        profile,
        kind,
        ownerBot,
        fallbackModel,
      })
      workerState.modelRef = resolvedModel?.ref ?? ''
      await applyWorkerModel(workerAgent, actualSessionId, resolvedModel?.selection)
      if (ownerBot && typeof rt.applyPermission === 'function') {
        try {
          await rt.applyPermission(ownerBot, actualSessionId)
        } catch {}
      }
      if (typeof ctx.sessionTitle?.rename === 'function') {
        try {
          await ctx.sessionTitle.rename(workerAgent.session, title)
        } catch {}
      }

      scopeWorkerAgentTools(workerAgent, workerState)
      if (typeof onReady === 'function') {
        await onReady({ workerState, actualSessionId, workerAgent, dir })
      }
      started = true

      workerAgent.followup(createUserMessage({
        content: [{ type: 'text', text: promptText }],
        source: {
          kind: sourceKind,
          form: kind,
          origin: 'subagent',
          ticketId: ticket.id,
          assignmentId: assignment.id,
        },
      }))

      await waitForWorkerIdle(workerAgent)
      return { workerState, actualSessionId, dir, resolvedModelRef: resolvedModel?.ref ?? '' }
    } catch (error) {
      if (!started) throw error
      workerState.turnError = workerState.turnError || (error?.message ?? String(error))
      return { workerState, actualSessionId, dir, resolvedModelRef: '' }
    } finally {
      workerState.agent = null
      try { rt.cancelApprovals?.(actualSessionId) } catch {}
      try { rt.mandateGuard?.clearWorkerCalls?.(actualSessionId) } catch {}
      try { rt.mandateGuard?.clearWorkerCalls?.(requestedSessionId) } catch {}
      for (const dispose of workerState.disposers.splice(0)) {
        try { dispose() } catch {}
      }
      activeWorkers.delete(requestedSessionId)
      activeWorkers.delete(actualSessionId)
      if (sessionCreated) {
        await archiveWorkerSession(actualSessionId)
      }
    }
  }

  async function runWithQuotaFallback(runArgs) {
    let primary
    let primaryPreStartError = null
    try {
      primary = await runIsolatedSession(runArgs)
    } catch (error) {
      if (!isQuotaOrRateLimitError(error?.message ?? String(error))) {
        throw error
      }
      primaryPreStartError = error
    }

    const shouldFallback = primaryPreStartError !== null || (
      !primary.workerState.report
      && !primary.workerState.circuitBreak
      && !primary.workerState.mandateViolation
      && isQuotaOrRateLimitError(primary.workerState.turnError)
    )
    if (!shouldFallback) return primary

    const fallbackRef = rt.ctrlModels?.getCtrlModels?.()?.fallback
    if (!fallbackRef || (primary?.resolvedModelRef && fallbackRef === primary.resolvedModelRef)) {
      if (primaryPreStartError) throw primaryPreStartError
      return primary
    }

    rt.warn?.(
      'ds-bot: %s for %s hit quota/rate limit (%s); retrying once with fallback %s',
      runArgs.kind,
      runArgs.ticket?.id ?? 'unknown',
      primaryPreStartError?.message ?? primary?.workerState?.turnError ?? '429',
      fallbackRef,
    )

    const fallbackRun = await runIsolatedSession({
      ...runArgs,
      requestedSessionId: `${runArgs.requestedSessionId}-fb`,
      requestedModel: fallbackRef,
      profile: undefined,
      fallbackModel: undefined,
    })

    if (primary) {
      fallbackRun.workerState.stepCount += primary.workerState.stepCount
      fallbackRun.workerState.tokenUsage += primary.workerState.tokenUsage
      if (primary.workerState.progressReports.length > 0) {
        fallbackRun.workerState.progressReports = [
          ...primary.workerState.progressReports,
          ...fallbackRun.workerState.progressReports,
        ]
      }
      if (!fallbackRun.workerState.report && fallbackRun.workerState.turnError) {
        fallbackRun.workerState.turnError = `${fallbackRun.workerState.turnError} (after fallback to ${fallbackRef})`
      }
    }
    return fallbackRun
  }

  async function submitRetrospectiveIfRequested(ticket, report, ownerIsPrivate) {
    if (!report?.retrospective || ownerIsPrivate) return ''
    try {
      const res = await rt.memoryBridge?.submitTicketRetrospective?.({
        ticket,
        content: report.retrospective,
        tags: report.retrospectiveTags,
        sessionId: undefined,
      })
      return res?.ok ? `\nMemory buffer candidate queued (${res.id}, target: ${res.target}).` : ''
    } catch {
      return ''
    }
  }

  async function rejectReview({
    store,
    ticket,
    assignment,
    mergedArtifacts,
    rejectionReason,
    rejectionCount,
    maxRejections,
    inheritedPayload,
    stepCount,
    tokenUsage,
    now,
  }) {
    if (rejectionCount < maxRejections) {
      const updated = store.update(ticket.id, {
        status: 'in_progress',
        nextStep: 'Fix acceptance verification failures and resubmit via ticket_report(status="review")',
        blockers: rejectionReason.slice(0, SHORT_TEXT_MAX),
        artifacts: mergedArtifacts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'review_rejected',
        reportSummary: rejectionReason.slice(0, SUMMARY_MAX),
        reportArtifacts: mergedArtifacts,
        stepCount,
        tokenUsage,
        error: rejectionReason.slice(0, SHORT_TEXT_MAX),
        now,
      })
      rt.ticketQueue.submitAssignment({
        ticketId: updated.id,
        priority: assignment.priority || 'normal',
        triggerKind: 'review_rejected',
        triggerRef: `${assignment.id}:reject:${rejectionCount + 1}`,
        prompt: assignment.prompt || '',
        idempotencyKey: `review-reject:${assignment.id}:${rejectionCount + 1}`,
        extraPayload: {
          ...inheritedPayload,
          rejectionCount: rejectionCount + 1,
          recoveryNote: `Previous review submission (${assignment.id}) failed acceptance checks:\n${rejectionReason}`,
        },
        now,
      })
      return
    }

    const blockedTicket = store.update(ticket.id, {
      status: 'blocked',
      nextStep: 'Review repeated acceptance failures and guide next step or re-dispatch',
      blockers: `Acceptance failed after ${rejectionCount + 1} attempt(s): ${rejectionReason}`.slice(0, SHORT_TEXT_MAX),
      artifacts: mergedArtifacts,
    })
    store.completeAssignment(assignment.id, {
      reportStatus: 'review_rejected',
      reportSummary: rejectionReason.slice(0, SUMMARY_MAX),
      reportArtifacts: mergedArtifacts,
      stepCount,
      tokenUsage,
      error: rejectionReason.slice(0, SHORT_TEXT_MAX),
      now,
    })
    await notifyChief(
      blockedTicket,
      [
        `Ticket ${blockedTicket.id} (${blockedTicket.title}) is now **blocked** after failing acceptance verification ${rejectionCount + 1} time(s).`,
        `Details:\n${rejectionReason}`,
        ...(mergedArtifacts.length > 0 ? [`Artifacts: ${mergedArtifacts.join(', ')}`] : []),
      ].join('\n\n'),
      { assignmentId: assignment.id, status: 'blocked' },
    )
  }

  async function finalizeWorkerOutcome({ store, effect, ticket, assignment, workerState, dir, ownerBot }) {
    const now = Date.now()
    const ownerIsPrivate = ownerBot?.private === true
    const latestTicket = store.get(ticket.id)
    if (!latestTicket || TERMINAL_TICKET_STATUSES.has(latestTicket.status)) {
      if (assignment.status === 'pending' || assignment.status === 'running') {
        store.completeAssignment(assignment.id, {
          reportStatus: 'skipped',
          reportSummary: 'Ticket became terminal before worker finalization.',
          stepCount: workerState.stepCount,
          tokenUsage: workerState.tokenUsage,
          now,
        })
      }
      return
    }

    const progressArts = workerState.progressReports.flatMap(r => r.artifacts)
    const report = workerState.report
    if (workerState.circuitBreak) {
      const cb = workerState.circuitBreak
      const mergedArts = mergeArtifacts(latestTicket.artifacts, progressArts)
      const updated = store.update(latestTicket.id, {
        status: 'blocked',
        blockers: cb.reason.slice(0, SHORT_TEXT_MAX),
        nextStep: `Inspect progress/artifacts and increase mandate/config ${cb.metric} budget or narrow scope before re-dispatching`,
        artifacts: mergedArts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'circuit_broken',
        reportSummary: cb.reason,
        reportArtifacts: mergedArts,
        stepCount: cb.stepCount,
        tokenUsage: cb.tokenUsage,
        error: cb.reason.slice(0, SHORT_TEXT_MAX),
        now,
      })
      await notifyChief(
        updated,
        [
          `Ticket ${updated.id} (${updated.title}) hit the **circuit breaker** (**${cb.metric}** limit: ${cb.metric === 'steps' ? `${cb.stepCount}/${cb.maxSteps}` : `${cb.tokenUsage}/${cb.maxTokens}`}) and entered **blocked**.`,
          `Reason: ${cb.reason}`,
          ...(mergedArts.length > 0 ? [`Artifacts: ${mergedArts.join(', ')}`] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'blocked', circuitBreak: true, metric: cb.metric },
      )
      return
    }
    if (!report) {
      const mergedArts = mergeArtifacts(latestTicket.artifacts, progressArts)
      const isTurnErr = Boolean(workerState.turnError)
      const reason = isTurnErr
        ? `Worker turn failed (${workerState.turnError}).`
        : 'Worker exited without calling structured ticket_report; free-text output is never inferred as status.'
      const blocked = store.update(latestTicket.id, {
        status: 'blocked',
        blockers: reason.slice(0, SHORT_TEXT_MAX),
        nextStep: isTurnErr
          ? 'Inspect turn error and re-dispatch ticket when resolved'
          : 'Re-dispatch ticket or inspect artifacts; Worker must end with ticket_report',
        artifacts: mergedArts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: isTurnErr ? 'turn_error' : 'missing_report',
        reportSummary: reason,
        reportArtifacts: mergedArts,
        stepCount: workerState.stepCount,
        tokenUsage: workerState.tokenUsage,
        error: reason.slice(0, SHORT_TEXT_MAX),
        now,
      })
      await notifyChief(
        blocked,
        [
          `Ticket ${blocked.id} (${blocked.title}) stopped in **blocked** state.`,
          `Reason: ${reason}`,
          ...(mergedArts.length > 0 ? [`Artifacts: ${mergedArts.join(', ')}`] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'blocked' },
      )
      return
    }

    const mergedArts = mergeArtifacts(latestTicket.artifacts, progressArts, report.artifacts)
    const totalSteps = workerState.stepCount
    const totalTokens = workerState.tokenUsage

    if (report.status === 'waiting_user') {
      const updated = store.update(latestTicket.id, {
        status: 'waiting_user',
        waitingOn: report.waitingOn ?? 'user',
        wakeCondition: report.wakeCondition ?? latestTicket.wakeCondition,
        nextStep: report.nextStep ?? 'Confirm or answer the Worker\'s question and re-dispatch',
        blockers: report.blockers ?? '',
        artifacts: mergedArts,
      })
      const violation = workerState.mandateViolation
      store.completeAssignment(assignment.id, {
        reportStatus: 'waiting_user',
        reportSummary: report.summary,
        reportArtifacts: report.artifacts,
        stepCount: totalSteps,
        tokenUsage: totalTokens,
        ...(violation ? { error: violation.reason.slice(0, SHORT_TEXT_MAX) } : {}),
        now,
      })
      await notifyChief(
        updated,
        [
          violation
            ? `Ticket ${updated.id} (${updated.title}) was escalated to **waiting_user** by **Mandate Guard** (tool \`${violation.toolName}\`, rule \`${violation.rule}\`).`
            : `Ticket ${updated.id} (${updated.title}) needs your decision (**waiting_user**).`,
          `Summary: ${report.summary}`,
          ...(updated.nextStep ? [`Next step: ${updated.nextStep}`] : []),
          ...(mergedArts.length > 0 ? [`Artifacts: ${mergedArts.join(', ')}`] : []),
          violation
            ? 'Review the blocked operation with the user (`show_view` or `ask_user`), update ticket mandate or instructions if approved, and re-dispatch.'
            : 'Present a concise `show_view` or `ask_user` card to collect the user\'s decision, then update or re-dispatch the ticket.',
        ].join('\n\n'),
        {
          assignmentId: assignment.id,
          status: 'waiting_user',
          ...(violation ? { mandateViolation: true, rule: violation.rule, toolName: violation.toolName } : {}),
        },
      )
      return
    }

    if (report.status === 'blocked') {
      const updated = store.update(latestTicket.id, {
        status: 'blocked',
        blockers: report.blockers || report.summary.slice(0, SHORT_TEXT_MAX),
        waitingOn: report.waitingOn ?? latestTicket.waitingOn,
        wakeCondition: report.wakeCondition ?? latestTicket.wakeCondition,
        nextStep: report.nextStep ?? latestTicket.nextStep,
        artifacts: mergedArts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'blocked',
        reportSummary: report.summary,
        reportArtifacts: report.artifacts,
        stepCount: totalSteps,
        tokenUsage: totalTokens,
        error: (report.blockers || report.summary).slice(0, SHORT_TEXT_MAX),
        now,
      })
      await notifyChief(
        updated,
        [
          `Ticket ${updated.id} (${updated.title}) reported **blocked**.`,
          `Summary: ${report.summary}`,
          ...(updated.blockers ? [`Blockers: ${updated.blockers}`] : []),
          ...(mergedArts.length > 0 ? [`Artifacts: ${mergedArts.join(', ')}`] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'blocked' },
      )
      return
    }

    if (report.status === 'failed') {
      const updated = store.update(latestTicket.id, {
        status: 'failed',
        blockers: report.blockers || report.summary.slice(0, SHORT_TEXT_MAX),
        nextStep: report.nextStep ?? '',
        artifacts: mergedArts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'failed',
        reportSummary: report.summary,
        reportArtifacts: report.artifacts,
        stepCount: totalSteps,
        tokenUsage: totalTokens,
        error: (report.blockers || report.summary).slice(0, SHORT_TEXT_MAX),
        now,
      })
      const retroSuffix = await submitRetrospectiveIfRequested(updated, report, ownerIsPrivate)
      await notifyChief(
        updated,
        [
          `Ticket ${updated.id} (${updated.title}) **failed**.`,
          `Summary: ${report.summary}`,
          ...(updated.blockers ? [`Reason: ${updated.blockers}`] : []),
          ...(mergedArts.length > 0 ? [`Artifacts: ${mergedArts.join(', ')}`] : []),
          ...(retroSuffix ? [retroSuffix.trim()] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'failed' },
      )
      return
    }

    // report.status === 'review': run R-2.6 layered acceptance verification.
    const spec = parseAcceptanceSpec(latestTicket.acceptance, effect.payload?.checks)
    const rejectionCount = Number.isInteger(effect.payload?.rejectionCount) ? effect.payload.rejectionCount : 0
    const maxRejections = spec.maxRejections ?? ctrlConfig.maxReviewRejections ?? DEFAULT_MAX_REJECTIONS
    const inheritedPayload = {
      ...(effect.payload?.requestedByBotId ? { requestedByBotId: effect.payload.requestedByBotId } : {}),
      ...(effect.payload?.workDir ? { workDir: effect.payload.workDir } : {}),
      ...(effect.payload?.model ? { model: effect.payload.model } : {}),
      ...(effect.payload?.profile ? { profile: effect.payload.profile } : {}),
      ...(Array.isArray(effect.payload?.skills) && effect.payload.skills.length > 0 ? { skills: effect.payload.skills } : {}),
      ...(Array.isArray(effect.payload?.checks) ? { checks: effect.payload.checks } : {}),
    }

    let checkSummary = ''
    let finalArtifacts = mergedArts
    let combinedSteps = totalSteps
    let combinedTokens = totalTokens

    if (spec.checks.length > 0) {
      const checkRes = await runMachineChecks(spec.checks, {
        workDir: dir,
        artifacts: mergedArts,
        runCommand,
        fileExists,
        fileStat,
        artifactStore: rt.artifacts,
        sessionId: workerState.sessionId,
      })
      finalArtifacts = mergeArtifacts(mergedArts, checkRes.failedArtifacts)
      checkSummary = checkRes.summary
      if (!checkRes.ok) {
        await rejectReview({
          store,
          ticket: latestTicket,
          assignment,
          mergedArtifacts: finalArtifacts,
          rejectionReason: checkRes.summary,
          rejectionCount,
          maxRejections,
          inheritedPayload,
          stepCount: combinedSteps,
          tokenUsage: combinedTokens,
          now,
        })
        return
      }
    }

    // Layer 2: optional clean independent reviewer session.
    if (spec.independentReview) {
      const reviewRun = await runWithQuotaFallback({
        kind: 'reviewer',
        requestedSessionId: `reviewer-${latestTicket.id}-${assignment.id}`,
        ticket: latestTicket,
        assignment,
        ownerBot,
        workDir: dir,
        requestedModel: undefined,
        fallbackModel: effect.payload?.model,
        title: `Review · ${latestTicket.id} ${latestTicket.title.slice(0, 36)}`,
        promptText: assembleReviewerPrompt({
          ticket: latestTicket,
          assignment,
          rubric: spec.independentReview,
          workerReport: report,
          artifacts: finalArtifacts,
        }),
        sourceKind: REVIEWER_SOURCE_KIND,
      })
      combinedSteps += reviewRun.workerState.stepCount
      combinedTokens += reviewRun.workerState.tokenUsage
      const revReport = reviewRun.workerState.report
      finalArtifacts = mergeArtifacts(finalArtifacts, revReport?.artifacts)

      if (!revReport || revReport.status === 'blocked' || revReport.status === 'failed') {
        const revReason = revReport
          ? `Independent reviewer rejected submission: ${revReport.blockers || revReport.summary}`
          : `Independent reviewer failed to produce structured verdict${reviewRun.workerState.turnError ? ` (${reviewRun.workerState.turnError})` : ''}.`
        await rejectReview({
          store,
          ticket: latestTicket,
          assignment,
          mergedArtifacts: finalArtifacts,
          rejectionReason: revReason,
          rejectionCount,
          maxRejections,
          inheritedPayload,
          stepCount: combinedSteps,
          tokenUsage: combinedTokens,
          now,
        })
        return
      }

      if (revReport.status === 'waiting_user') {
        const waitingTicket = store.update(latestTicket.id, {
          status: 'waiting_user',
          waitingOn: revReport.waitingOn ?? 'user',
          wakeCondition: revReport.wakeCondition ?? latestTicket.wakeCondition,
          nextStep: revReport.nextStep ?? 'User decision needed after independent review',
          artifacts: finalArtifacts,
        })
        store.completeAssignment(assignment.id, {
          reportStatus: 'waiting_user',
          reportSummary: revReport.summary,
          reportArtifacts: finalArtifacts,
          stepCount: combinedSteps,
          tokenUsage: combinedTokens,
          now,
        })
        await notifyChief(
          waitingTicket,
          [
            `Ticket ${waitingTicket.id} (${waitingTicket.title}) requires human decision after independent review (**waiting_user**).`,
            `Reviewer summary: ${revReport.summary}`,
            ...(finalArtifacts.length > 0 ? [`Artifacts: ${finalArtifacts.join(', ')}`] : []),
          ].join('\n\n'),
          { assignmentId: assignment.id, status: 'waiting_user' },
        )
        return
      }

      checkSummary = [checkSummary, `Independent review passed: ${revReport.summary}`].filter(Boolean).join('\n')
    }

    // Speculative Pre-Work completion: convert read_only research output into a One-Click Decision Card
    if (effect.payload?.triggerKind === 'speculative_prework' && rt.decisionCards?.createFromReport) {
      const card = rt.decisionCards.createFromReport({
        ticket: latestTicket,
        report,
        eventMeta: effect.payload,
      })
      const waitingTicket = store.update(latestTicket.id, {
        status: 'waiting_user',
        waitingOn: card ? `decision_card:${card.id}` : 'user',
        nextStep: card ? `点击决策卡选项拍板：${card.options.map(o => o.label).join(' / ')}` : 'User decision required',
        blockers: '',
        artifacts: finalArtifacts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'waiting_user',
        reportSummary: report.summary,
        reportArtifacts: finalArtifacts,
        stepCount: combinedSteps,
        tokenUsage: combinedTokens,
        now,
      })
      await notifyChief(
        waitingTicket,
        [
          `Speculative pre-work ready for **${waitingTicket.title}** (${waitingTicket.id}${card ? ` · card ${card.id}` : ''}).`,
          card ? `Findings: ${card.summary}` : `Findings: ${report.summary}`,
          ...(card?.options?.length ? [`Options: ${card.options.map(o => `[${o.label}]`).join(' | ')}`] : []),
          ...(finalArtifacts.length > 0 ? [`Artifacts: ${finalArtifacts.join(', ')}`] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'waiting_user', triggerKind: effect.payload?.triggerKind ?? '', decisionCardId: card?.id ?? '' },
      )
      return
    }

    // Layer 3 / Finalization: auto-complete pure automated tickets, else hand to Chief/user for review.
    if (spec.checks.length > 0 && !spec.needsHuman && spec.autoComplete !== false) {
      const doneTicket = store.update(latestTicket.id, {
        status: 'done',
        blockers: '',
        waitingOn: '',
        nextStep: '',
        artifacts: finalArtifacts,
      })
      store.completeAssignment(assignment.id, {
        reportStatus: 'done',
        reportSummary: report.summary,
        reportArtifacts: finalArtifacts,
        stepCount: combinedSteps,
        tokenUsage: combinedTokens,
        now,
      })
      if (!ownerIsPrivate) {
        await rt.memoryBridge?.recordTicketMilestone?.({
          ticket: doneTicket,
          summary: report.summary,
          artifacts: finalArtifacts,
        }).catch(() => {})
        try {
          rt.skillDistiller?.distillCompletedTicket?.({
            ticket: doneTicket,
            assignment,
            reportSummary: report.summary,
            checkSummary,
            artifacts: finalArtifacts,
          })
        } catch (distillErr) {
          rt.warn?.('ds-bot: skill distillation for %s failed: %s', doneTicket.id, distillErr?.message ?? distillErr)
        }
      }
      const retroSuffix = await submitRetrospectiveIfRequested(doneTicket, report, ownerIsPrivate)
      await notifyChief(
        doneTicket,
        [
          `Ticket ${doneTicket.id} (${doneTicket.title}) is **done** (acceptance checks passed).`,
          `Summary: ${report.summary}`,
          ...(checkSummary ? [`Verification: ${checkSummary}`] : []),
          ...(finalArtifacts.length > 0 ? [`Artifacts: ${finalArtifacts.join(', ')}`] : []),
          ...(retroSuffix ? [retroSuffix.trim()] : []),
        ].join('\n\n'),
        { assignmentId: assignment.id, status: 'done', triggerKind: effect.payload?.triggerKind ?? '' },
      )
      return
    }

    const reviewTicket = store.update(latestTicket.id, {
      status: 'review',
      blockers: '',
      nextStep: report.nextStep || 'Review deliverables and confirm completion',
      artifacts: finalArtifacts,
    })
    store.completeAssignment(assignment.id, {
      reportStatus: 'review',
      reportSummary: report.summary,
      reportArtifacts: finalArtifacts,
      stepCount: combinedSteps,
      tokenUsage: combinedTokens,
      now,
    })
    await notifyChief(
      reviewTicket,
      [
        `Ticket ${reviewTicket.id} (${reviewTicket.title}) is ready for **review**.`,
        `Summary: ${report.summary}`,
        ...(checkSummary ? [`Automated checks: ${checkSummary}`] : []),
        ...(spec.humanNotes.length > 0 ? [`Human sign-off required: ${spec.humanNotes.join('; ')}`] : []),
        ...(finalArtifacts.length > 0 ? [`Artifacts: ${finalArtifacts.join(', ')}`] : []),
        'Present a concise `show_view` confirmation card if user approval is needed, then close via `ticket_update`.',
      ].join('\n\n'),
      { assignmentId: assignment.id, status: 'review', triggerKind: effect.payload?.triggerKind ?? '' },
    )
  }

  async function handleDispatchAssignment(effect) {
    const store = rt.openTicketStore()
    const ticket = store.get(effect.ticketId)
    const assignment = store.getAssignment(effect.assignmentId)
    const now = Date.now()

    if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) {
      if (assignment && (assignment.status === 'pending' || assignment.status === 'running')) {
        store.completeAssignment(assignment.id, {
          reportStatus: 'skipped',
          reportSummary: 'Ticket is terminal or no longer exists.',
          now,
        })
      }
      return
    }

    if (!assignment || assignment.status === 'ended' || assignment.status === 'interrupted') {
      return
    }

    const ownerBot = rt.botOf?.(ticket.ownerBotId)
    const ownerIsPrivate = ownerBot?.private === true
    const matchText = [ticket.title, ticket.goal, ticket.mandate, assignment.prompt].filter(Boolean).join('\n')
    const entities = !ownerIsPrivate ? rt.memoryBridge?.matchEntities?.(matchText) : undefined
    const lessons = !ownerIsPrivate ? rt.memoryBridge?.matchLessons?.(matchText) : undefined
    const skills = !ownerIsPrivate ? rt.ctrlSkills?.resolveSkillsForWorker?.({
      explicitNames: Array.isArray(effect.payload?.skills) ? effect.payload.skills : [],
      direction: typeof effect.payload?.profile === 'string' ? effect.payload.profile : '',
      matchText,
    }) : undefined
    const recoveryNote = typeof effect.payload?.recoveryNote === 'string' ? effect.payload.recoveryNote : ''

    const promptText = assembleWorkerPrompt({
      ticket,
      assignment,
      skills,
      entities,
      lessons,
      recoveryNote,
    })

    const { workerState, dir } = await runWithQuotaFallback({
      kind: 'worker',
      requestedSessionId: `worker-${ticket.id}-${assignment.id}`,
      ticket,
      assignment,
      ownerBot,
      workDir: effect.payload?.workDir,
      requestedModel: effect.payload?.model,
      profile: effect.payload?.profile,
      title: `Worker · ${ticket.id} ${ticket.title.slice(0, 40)}`,
      promptText,
      sourceKind: WORKER_SOURCE_KIND,
      onReady: ({ workerState: stateRef, actualSessionId }) => {
        const currentAsg = store.getAssignment(assignment.id)
        if (currentAsg?.status === 'pending') {
          store.startAssignment(assignment.id, { workerSessionId: actualSessionId, now: Date.now() })
        }
        const latestTicket = store.get(ticket.id) ?? ticket
        if (latestTicket.status === 'open' || latestTicket.status === 'blocked' || latestTicket.status === 'waiting_user') {
          const updated = store.update(latestTicket.id, { status: 'in_progress', blockers: '' })
          stateRef.ticket = updated
          stateRef.mandate = updated.mandate
        } else {
          stateRef.ticket = latestTicket
          stateRef.mandate = latestTicket.mandate
        }
      },
    })

    await finalizeWorkerOutcome({
      store,
      effect,
      ticket: workerState.ticket,
      assignment,
      workerState,
      dir,
      ownerBot,
    })
  }

  async function handleRecoverAssignment(effect) {
    const oldSessionId = effect.payload?.workerSessionId
    if (typeof oldSessionId === 'string' && oldSessionId !== '') {
      await archiveWorkerSession(oldSessionId)
    }

    const store = rt.openTicketStore()
    const ticket = store.get(effect.ticketId)
    if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) return

    const interrupted = effect.assignmentId ? store.getAssignment(effect.assignmentId) : undefined
    const recoveryNote = typeof effect.payload?.recoveryNote === 'string' && effect.payload.recoveryNote.trim() !== ''
      ? effect.payload.recoveryNote.trim()
      : interrupted?.recoveryNote || 'Interrupted by host restart before completion.'

    const autoResume = ctrlConfig.autoResumeInterrupted !== false
    if (autoResume && interrupted && interrupted.triggerKind !== 'recovery') {
      const origEffects = store.listEffects({ assignmentId: interrupted.id, limit: 5 })
      const origDispatch = origEffects.find(eff => eff.kind === 'dispatch_assignment')
      const origPayload = origDispatch?.payload ?? {}
      rt.ticketQueue.submitAssignment({
        ticketId: ticket.id,
        priority: interrupted.priority || 'normal',
        triggerKind: 'recovery',
        triggerRef: interrupted.id,
        prompt: interrupted.prompt || '',
        idempotencyKey: `resume:${interrupted.id}`,
        extraPayload: {
          ...(origPayload.requestedByBotId ? { requestedByBotId: origPayload.requestedByBotId } : {}),
          ...(origPayload.workDir ? { workDir: origPayload.workDir } : {}),
          ...(origPayload.model ? { model: origPayload.model } : {}),
          ...(Array.isArray(origPayload.skills) && origPayload.skills.length > 0 ? { skills: origPayload.skills } : {}),
          ...(Array.isArray(origPayload.checks) ? { checks: origPayload.checks } : {}),
          recoveryNote,
          recoveredFromAssignmentId: interrupted.id,
        },
      })
      return
    }

    const blocked = store.update(ticket.id, {
      status: 'blocked',
      blockers: recoveryNote.slice(0, SHORT_TEXT_MAX),
      nextStep: 'Inspect interrupted recovery attempt and re-dispatch manually if needed',
    })
    await notifyChief(
      blocked,
      [
        `Ticket ${blocked.id} (${blocked.title}) was interrupted during recovery and marked **blocked** to avoid a crash loop.`,
        `Recovery note: ${recoveryNote}`,
      ].join('\n\n'),
      { assignmentId: interrupted?.id, status: 'blocked' },
    )
  }

  async function handleDeadEffect(deadEffect) {
    if (!deadEffect?.ticketId) return
    if (typeof rt.hasTicketStore === 'function' && !rt.hasTicketStore()) return
    const store = rt.openTicketStore()
    const now = Date.now()
    const attempts = Number.isInteger(deadEffect.attempts) ? deadEffect.attempts : 1
    const errText = typeof deadEffect.lastError === 'string' && deadEffect.lastError.trim() !== ''
      ? deadEffect.lastError.trim()
      : 'unknown error'
    const reason = `Worker dispatch failed after ${attempts} attempt(s): ${errText}`

    const assignment = deadEffect.assignmentId ? store.getAssignment(deadEffect.assignmentId) : undefined
    if (assignment && (assignment.status === 'pending' || assignment.status === 'running')) {
      store.completeAssignment(assignment.id, {
        reportStatus: 'dispatch_failed',
        reportSummary: reason.slice(0, SUMMARY_MAX),
        error: errText.slice(0, SHORT_TEXT_MAX),
        now,
      })
    }

    const ticket = store.get(deadEffect.ticketId)
    if (!ticket || TERMINAL_TICKET_STATUSES.has(ticket.status)) return

    const blockedTicket = store.update(ticket.id, {
      status: 'blocked',
      blockers: reason.slice(0, SHORT_TEXT_MAX),
      nextStep: 'Inspect dispatch error and re-dispatch ticket when resolved',
    })
    await notifyChief(
      blockedTicket,
      [
        `Ticket ${blockedTicket.id} (${blockedTicket.title}) failed to dispatch and is now **blocked**.`,
        `Reason: ${reason}`,
      ].join('\n\n'),
      {
        ...(deadEffect.assignmentId ? { assignmentId: deadEffect.assignmentId } : {}),
        effectId: deadEffect.id,
        status: 'blocked',
      },
    )
  }

  function trackWorkerSessionEvent(session, event) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const worker = activeWorkers.get(sessionId)
    if (!worker) return

    const data = event?.data ?? {}
    if (event?.type === 'step/end') {
      worker.stepCount += 1
      rt.mandateGuard?.checkBudget?.(worker)
    } else if (event?.type === 'llm/retry-started') {
      worker.usageRetry = worker.usageRetry?.turn === data.turn && worker.usageRetry?.step === data.step
        ? { ...worker.usageRetry, count: worker.usageRetry.count + 1 }
        : { turn: data.turn, step: data.step, count: 1 }
    } else if (event?.type === 'assistant/message' || event?.type === 'assistant/attempt') {
      const tokens = extractUsageFromEvent(event)
      if (tokens > 0) {
        const usageByCall = (worker.usageByCall ??= new Map())
        const hasTurnStep = Number.isInteger(data.turn) && Number.isInteger(data.step)
        const attempt = hasTurnStep && worker.usageRetry?.turn === data.turn && worker.usageRetry?.step === data.step
          ? worker.usageRetry.count
          : 0
        const key = hasTurnStep ? `${data.turn}:${data.step}:${attempt}` : `anon:${usageByCall.size}`
        usageByCall.set(key, tokens)
        let total = 0
        for (const value of usageByCall.values()) total += value
        worker.tokenUsage = total
        rt.mandateGuard?.checkBudget?.(worker)
      }
    } else if (event?.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      const err = event.data.reason.error
      const code = typeof err?.code === 'string' ? err.code : 'TURN_ERROR'
      const msg = typeof err?.message === 'string' && err.message.trim() !== '' ? err.message.trim() : ''
      worker.turnError = msg ? `${code}: ${msg}` : code
    }
  }

  return {
    isWorkerSession,
    workerContextOf,
    workerSystemPromptFor: sessionId => {
      const worker = activeWorkers.get(sessionId)
      return worker ? workerSystemPrompt(worker) : ''
    },
    trackWorkerSessionEvent,
    handleDispatchAssignment,
    handleRecoverAssignment,
    handleDeadEffect,
    notifyChief,
    runMachineChecks,
    activeWorkerCount: () => activeWorkers.size,
    listActiveWorkers: () => [...activeWorkers.values()].map(w => ({
      sessionId: w.sessionId,
      ticketId: w.ticketId,
      assignmentId: w.assignmentId,
      ownerBotId: w.ownerBotId,
      role: w.kind,
      startedAt: w.startedAt,
      model: w.modelRef ?? '',
    })),
  }
}

export function install(rt) {
  const { ctx } = rt
  const executor = createWorkerExecutor(rt)

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'ctrl-worker',
    order: 642,
    interpolate: false,
    text: context => executor.workerSystemPromptFor(context?.agent?.id),
  }), 'ds-bot: worker identity section')

  ctx.on('session/event', (session, event) => {
    executor.trackWorkerSessionEvent(session, event)
  })

  rt.ticketQueue?.registerEffectHandler('dispatch_assignment', executor.handleDispatchAssignment, {
    onDead: executor.handleDeadEffect,
  })
  rt.ticketQueue?.registerEffectHandler('recover_assignment', executor.handleRecoverAssignment, {
    onDead: executor.handleDeadEffect,
  })

  rt.teamTools.push(defineTool({
    name: 'ticket_dispatch',
    description: 'Dispatch an active Ticket to an ephemeral, isolated background Worker session. The Worker executes silently and wakes Chief only when done, blocked, waiting_user, failed, or ready for review.',
    parameters: {
      id: { type: 'string', required: true, description: 'Ticket id (e.g. tkt-1234abcd).' },
      prompt: { type: 'string', description: 'Concrete assignment instructions for this Worker run.' },
      priority: { type: 'string', enum: ['normal', 'human'], description: 'Queue priority: "normal" (default) or "human" (uses +1 human reserve slot).' },
      work_dir: { type: 'string', description: 'Optional full path to override working directory for this run.' },
      model: { type: 'string', description: 'Optional provider/model ref to run this Worker on (highest priority).' },
      profile: { type: 'string', enum: MODEL_DIRECTIONS, description: `Optional task direction for recommended model selection (${MODEL_DIRECTIONS.join(', ')}).` },
      direction: { type: 'string', enum: MODEL_DIRECTIONS, description: 'Alias for profile (task direction for recommended model selection).' },
      skills: { type: 'array', items: { type: 'string' }, description: 'Optional Skill names (e.g. ["ticket-dispatch-sop"]) to assemble into this Worker context.' },
      idempotency_key: { type: 'string', description: 'Optional deduplication key so repeated dispatch calls return the existing assignment.' },
      expected_revision: { type: 'integer', description: 'Optional optimistic lock revision check before dispatching.' },
    },
    output,
    async execute(args, execCtx) {
      await rt.load()
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) return `Cannot dispatch ticket: ${readOnly}`
      const self = rt.selfOf?.(execCtx.agent?.id)
      const caller = rt.botOf?.(self)
      if (caller === undefined) return 'Only Bots on the team can use ticket_dispatch.'

      const callerIsMain = rt.isMain?.(caller.id) === true
      const callerIsPrivate = caller.private === true
      if (!callerIsMain && !callerIsPrivate) {
        return 'Only a Main Bot (or a private Bot for its own ticket) can dispatch background Workers.'
      }

      if (!rt.hasTicketStore?.()) {
        return `Ticket not found: ${args.id}`
      }
      const store = rt.openTicketStore()
      const ticket = store.get(args.id)
      if (ticket === undefined || !(rt.canViewTicket ? rt.canViewTicket(caller.id, ticket) : true)) {
        return `Ticket not found: ${args.id}`
      }
      if (callerIsPrivate && ticket.ownerBotId !== caller.id) {
        return 'A private Bot can only dispatch tickets owned by itself.'
      }
      if (TERMINAL_TICKET_STATUSES.has(ticket.status)) {
        return `Cannot dispatch ticket ${ticket.id}: status is already "${ticket.status}".`
      }
      if (args.expected_revision !== undefined && ticket.revision !== args.expected_revision) {
        return `Revision conflict: ticket ${ticket.id} is at revision ${ticket.revision}, expected ${args.expected_revision}.`
      }

      let workDir
      if (typeof args.work_dir === 'string' && args.work_dir.trim() !== '') {
        try {
          workDir = rt.cleanWorkDir ? await rt.cleanWorkDir(args.work_dir) : args.work_dir.trim()
          if (workDir && rt.privateClash) {
            const clash = await rt.privateClash(workDir)
            if (clash) return `${workDir} is in or around the folder of ${clash.name}, a private Bot, so this Worker cannot work there.`
          }
        } catch (error) {
          return `Invalid work_dir: ${error.message}`
        }
      }

      let resolvedModel
      if (typeof args.model === 'string' && args.model.trim() !== '') {
        try {
          resolvedModel = rt.resolveModel ? await rt.resolveModel(args.model) : args.model.trim()
        } catch (error) {
          return `Invalid model: ${error.message}`
        }
      }

      const rawProfile = typeof args.profile === 'string' && args.profile.trim() !== ''
        ? args.profile.trim().toLowerCase()
        : (typeof args.direction === 'string' && args.direction.trim() !== '' ? args.direction.trim().toLowerCase() : '')
      if (rawProfile && !MODEL_DIRECTIONS.includes(rawProfile)) {
        return `Invalid direction "${rawProfile}". Valid directions: ${MODEL_DIRECTIONS.join(', ')}.`
      }

      const rawSkills = Array.isArray(args.skills)
        ? [...new Set(args.skills.map(item => String(item ?? '').trim()).filter(Boolean))].slice(0, 5)
        : []

      try {
        const res = rt.ticketQueue.submitAssignment({
          ticketId: ticket.id,
          priority: args.priority === 'human' ? 'human' : 'normal',
          triggerKind: 'manual',
          triggerRef: caller.id,
          prompt: args.prompt ?? '',
          idempotencyKey: args.idempotency_key,
          extraPayload: {
            requestedByBotId: caller.id,
            ...(workDir ? { workDir } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
            ...(rawProfile ? { profile: rawProfile } : {}),
            ...(rawSkills.length > 0 ? { skills: rawSkills } : {}),
          },
        })
        if (res.deduplicated) {
          return `Dispatch deduplicated for ticket ${ticket.id}: reusing assignment ${res.assignment?.id ?? 'unknown'} (status: ${res.assignment?.status ?? 'unknown'}, effect: ${res.effect.id}).`
        }
        return `Dispatched background Worker for ticket ${ticket.id} (assignment ${res.assignment.id}, effect ${res.effect.id}, priority ${res.assignment.priority}). It runs silently and reports back on completion, failure, review, or waiting_user.`
      } catch (error) {
        return `Could not dispatch ticket: ${error.message}`
      }
    },
  }))

  rt.isWorkerSession = executor.isWorkerSession
  rt.workerContextOf = executor.workerContextOf
  rt.workerExecutor = executor
}
