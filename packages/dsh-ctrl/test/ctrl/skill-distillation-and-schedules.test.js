import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { isToolAllowedInReadOnly } from '../../src/host/ctrl/mandate-guard.js'
import { extractWorkflowIdsFromScheduleText } from '../../src/host/ctrl/scheduled-workflows.js'
import { shouldDistillTicket, slugifySkillName } from '../../src/host/ctrl/skill-distiller.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Worker', role: 'Dev', instructions: '', createdAt: 2 },
    p1: { id: 'p1', sessionId: 'p1', name: 'Diary', role: 'Private', private: true, instructions: '', createdAt: 3 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

async function waitUntil(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(fn(), `Timed out waiting after ${timeoutMs}ms`)
}

function createHostScheduleMock() {
  const tasks = new Map()
  const edits = []
  let seq = 1
  return {
    tasks,
    edits,
    async create({ title, prompt, timing, target }) {
      const id = `sched-${seq++}`
      tasks.set(id, { id, title, prompt, timing, target, status: 'active' })
      return { id }
    },
    async catalog() {
      return [...tasks.values()]
    },
    async edit(req) {
      edits.push(req)
      const entry = tasks.get(req.id)
      if (!entry) return { id: req.id }
      if (req.action === 'delete') tasks.delete(req.id)
      else if (req.action === 'pause') entry.status = 'paused'
      else if (req.action === 'resume') entry.status = 'active'
      return { id: req.id }
    },
  }
}

function setupCtrlHarness(t, { withSchedule = true, workerHandler } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-distill-sched-'))
  const teamWorkspace = join(home, 'workspace')
  mkdirSync(teamWorkspace, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, workspaceId: 'ws-team' }))

  const workspaces = new Map([['ws-team', { id: 'ws-team', path: teamWorkspace }]])
  const liveAgents = new Map()
  const workerPrompts = []
  const schedule = withSchedule ? createHostScheduleMock() : undefined
  let route
  let rt

  const ctx = fakeContext({
    services: {
      ...(schedule ? { schedule } : {}),
      agentPresets: { list: async () => [{ id: 'standard' }] },
      agents: {
        list: () => [...liveAgents.values()],
        get: id => liveAgents.get(id),
      },
    },
  })
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }

  function ensureAgent(sessionId, { origin, cwd, parentSession } = {}) {
    if (liveAgents.has(sessionId)) return liveAgents.get(sessionId)
    const scoped = new Map()
    let idleWaiters = []
    let busy = false
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { id: sessionId, cwd: cwd ?? teamWorkspace, origin, parentSession }, deriveMessages: () => [] },
      status: 'idle',
      model: { select: () => {} },
      ctx: {
        tools: {
          register: (def) => { scoped.set(def.name, def); return () => scoped.delete(def.name) },
          restrict: () => () => {},
        },
        effect: fn => (typeof fn === 'function' ? fn() : undefined),
        on: () => () => {},
      },
      async whenIdle() {
        if (!busy) return
        await new Promise(resolve => idleWaiters.push(resolve))
      },
      cancel() {
        busy = false
        for (const res of idleWaiters.splice(0)) res()
      },
      followup(message) {
        if (sessionId === 'm1' || sessionId === 'b2' || sessionId === 'p1') return
        const text = typeof message === 'string'
          ? message
          : (Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('\n') : String(message ?? ''))
        workerPrompts.push(text)
        busy = true
        queueMicrotask(() => {
          void (async () => {
            try {
              const callTool = (name, args) => {
                const toolDef = scoped.get(name) ?? rt.teamTools.find(item => item.name === name)
                return toolDef.execute(args, { agent, name, callId: `c-${name}` })
              }
              if (workerHandler) {
                await workerHandler({ sessionId, text, callTool })
              } else {
                await callTool('ticket_report', { status: 'review', summary: 'Executed scheduled workflow cleanly.' })
              }
            } finally {
              busy = false
              for (const res of idleWaiters.splice(0)) res()
            }
          })()
        })
      },
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  Object.assign(ctx, {
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async (path) => {
        const ws = { id: `ws-${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async (opts) => {
        const sid = opts.sessionId ?? `wk-${liveAgents.size + 1}`
        ensureAgent(sid, { origin: opts.origin, cwd: opts.cwd, parentSession: opts.parentSession })
        return { sessionId: sid }
      },
      resolveAgent: async sessionId => ({ agent: ensureAgent(sessionId) }),
      selectModel: async () => ({ selected: { provider: 'deepseek', model: 'deepseek-chat' } }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  ensureAgent('m1')
  ensureAgent('b2')
  ensureAgent('p1')

  rt = createRuntime(ctx, { home, memory: false, ctrl: { effectPollMs: 50 } })
  rt.desiredModel = async () => 'deepseek/deepseek-chat'
  rt.ensureCapabilities = async () => {}
  rt.deliver = async () => 'ex-1'

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const callEndpoint = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  return { home, teamWorkspace, rt, ctx, schedule, workerPrompts, callEndpoint }
}

test('completed non-trivial ticket distills a decision card, saves SKILL.md on approval, and equips next Worker', async (t) => {
  const { home, teamWorkspace, rt, workerPrompts, callEndpoint } = setupCtrlHarness(t, {
    workerHandler: async ({ callTool }) => {
      await callTool('ticket_report', {
        status: 'review',
        summary: 'Generated release report artifact and verified output file.',
      })
    },
  })

  writeFileSync(join(teamWorkspace, 'report.md'), '# Release Report\nAll checks ok.\n', 'utf8')
  await rt.load()

  const createTool = rt.teamTools.find(item => item.name === 'ticket_create')
  const dispatchTool = rt.teamTools.find(item => item.name === 'ticket_dispatch')

  const createdOut = await createTool.execute(
    {
      title: 'Weekly Release Audit',
      goal: 'Inspect workspace logs, run automated check, and produce report.md',
      mandate: 'maxSteps: 10',
      acceptance: 'file_nonempty: report.md',
    },
    { agent: { id: 'm1' } },
  )
  const firstId = /(tkt-[a-f0-9]+)/.exec(createdOut)[1]

  await dispatchTool.execute({ id: firstId, prompt: 'Run audit' }, { agent: { id: 'm1' } })
  await waitUntil(() => rt.openTicketStore().get(firstId)?.status === 'done', 5000)

  const cards = rt.decisionCards.list({ status: 'pending' })
  assert.equal(cards.length, 1)
  assert.equal(cards[0].eventSource, 'skill-distiller')
  assert.match(cards[0].title, /^\[技能蒸馏\]/)

  const inbox = (await callEndpoint('ctrl-inbox')).value
  assert.equal(inbox.counts.decisions, 1)

  const workflows = (await callEndpoint('ctrl-workflows')).value
  assert.equal(workflows.decisionCards.length, 1)

  const resolved = (await callEndpoint('ctrl-decision-resolve', {
    id: cards[0].id,
    optionId: 'save_skill',
  })).value
  assert.equal(resolved.ok, true)
  assert.equal(resolved.action, 'save_skill')
  const skillName = resolved.skill.slug
  assert.ok(existsSync(join(home, 'skills', skillName, 'SKILL.md')))
  const savedSkillMd = readFileSync(join(home, 'skills', skillName, 'SKILL.md'), 'utf8')
  assert.match(savedSkillMd, /file_nonempty: report\.md/)

  assert.ok(rt.ctrlSkills.listSkills().some(s => s.name === skillName && s.source === 'user'))

  // Next Worker explicitly equips the newly distilled skill
  const nextOut = await createTool.execute(
    { title: 'Follow-up Audit', goal: 'Reuse the distilled weekly audit playbook' },
    { agent: { id: 'm1' } },
  )
  const secondId = /(tkt-[a-f0-9]+)/.exec(nextOut)[1]
  await dispatchTool.execute(
    { id: secondId, prompt: 'Run follow-up', skills: [skillName] },
    { agent: { id: 'm1' } },
  )
  await waitUntil(() => rt.openTicketStore().get(secondId)?.status === 'review', 5000)
  assert.match(workerPrompts.at(-1), new RegExp(`### Skill: ${skillName} \\(user\\)`))
})

test('skill distiller filters trivial, prework, and private tickets and prevents duplicate distillation', async (t) => {
  const { home, rt, callEndpoint } = setupCtrlHarness(t)
  await rt.load()

  assert.match(slugifySkillName('每周五总结脚本', 'tkt-1'), /^skill-[a-f0-9]{8}$/)
  assert.equal(shouldDistillTicket({ ticket: { status: 'done', title: '[预调研] Mail', goal: 'Short check', acceptance: '' } }), false)
  assert.equal(shouldDistillTicket({ ticket: { status: 'done', title: 'Quick chat', goal: 'Short', acceptance: '' } }), false)

  const store = rt.openTicketStore()
  const privCreated = store.create({
    title: 'Private Task',
    goal: 'Handle private notes with verification',
    acceptance: 'cmd: echo ok',
    ownerBotId: 'p1',
    createdByBotId: 'p1',
    status: 'review',
  })
  const privTicket = store.update(privCreated.id, { status: 'done' })
  const privRes = rt.skillDistiller.distillCompletedTicket({ ticket: privTicket })
  assert.equal(privRes.distilled, false)
  assert.equal(privRes.reason, 'PRIVATE_BOT')

  const realCreated = store.create({
    title: 'CI Health Script',
    goal: 'Run repository test checks and summarize failures accurately',
    acceptance: 'cmd: npm test',
    ownerBotId: 'b2',
    createdByBotId: 'm1',
    status: 'review',
  })
  const realTicket = store.update(realCreated.id, { status: 'done' })
  const first = rt.skillDistiller.distillCompletedTicket({ ticket: realTicket })
  assert.equal(first.distilled, true)
  const second = rt.skillDistiller.distillCompletedTicket({ ticket: realTicket })
  assert.equal(second.distilled, false)
  assert.equal(second.reason, 'ALREADY_DISTILLED')

  await callEndpoint('ctrl-decision-resolve', { id: first.card.id, optionId: 'dismiss' })
  assert.equal(existsSync(join(home, 'skills', first.draft.name, 'SKILL.md')), false)
})

test('ctrl_workflow_schedule enforces permissions, deduplicates names, executes schedule triggers, and prevents overlapping runs', async (t) => {
  const { rt, ctx, schedule, workerPrompts, callEndpoint } = setupCtrlHarness(t)
  await rt.load()

  assert.equal(isToolAllowedInReadOnly('ctrl_workflow_schedule'), false)

  const wfTool = rt.teamTools.find(item => item.name === 'ctrl_workflow_schedule')
  assert.ok(wfTool)

  // Non-main and private Bots are denied
  assert.match(await wfTool.execute({ action: 'list' }, { agent: { id: 'b2' } }), /Only a non-private Main Bot/)
  assert.match(await wfTool.execute({ action: 'list' }, { agent: { id: 'p1' } }), /Only a non-private Main Bot/)

  // Create daily workflow
  const created = await wfTool.execute({
    action: 'create',
    name: 'Morning Repo Digest',
    timing_kind: 'daily',
    time: '09:00',
    time_zone: 'Asia/Shanghai',
    goal: 'Summarize recent commits and open tickets',
    direction: 'research',
    skills: ['scheduled-routines'],
  }, { agent: { id: 'm1' } })
  assert.match(created, /Created scheduled workflow (swf-[a-f0-9]+)/)
  const wfId = /(swf-[a-f0-9]+)/.exec(created)[1]

  assert.equal(schedule.tasks.size, 1)
  const [schedEntry] = [...schedule.tasks.values()]
  assert.deepEqual(extractWorkflowIdsFromScheduleText(schedEntry.prompt), [wfId])

  // Duplicate name guard
  const dup = await wfTool.execute({
    action: 'create',
    name: '  morning repo digest ',
    timing_kind: 'every',
    every_minutes: 60,
    goal: 'Duplicate',
  }, { agent: { id: 'm1' } })
  assert.match(dup, /already exists/)

  // Simulate DSH schedule reminder event hitting Chief session -> creates Ticket & dispatches Worker
  const schedEvent = {
    id: 'evt-sched-1',
    type: 'user/message',
    data: {
      source: { kind: 'schedule' },
      content: `[SCHEDULE REMINDER]\nreminder_prompt_json: ${JSON.stringify(schedEntry.prompt)}`,
    },
  }
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'm1' }, schedEvent)
  }

  await waitUntil(() => {
    const listed = rt.scheduledWorkflows.listWorkflows()
    return listed[0]?.runCount === 1 && rt.openTicketStore().get(listed[0].lastTicketId)?.status === 'review'
  }, 5000)

  assert.match(workerPrompts.at(-1), /### Skill: scheduled-routines \(bundled\)/)

  // Overlapping schedule firing while previous Ticket is still active (`review`) is skipped safely
  const skipped = await rt.scheduledWorkflows.runWorkflow(wfId, { triggerKind: 'schedule', triggerRef: 'evt-sched-2' })
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.reason, 'PREVIOUS_TICKET_ACTIVE')

  // Mark previous ticket done, then pause/resume/run_now/delete
  const activeTicketId = rt.scheduledWorkflows.listWorkflows()[0].lastTicketId
  rt.openTicketStore().update(activeTicketId, { status: 'done' })

  assert.match(await wfTool.execute({ action: 'pause', id: wfId }, { agent: { id: 'm1' } }), /now paused/)
  assert.equal(schedule.tasks.get(schedEntry.id).status, 'paused')

  assert.match(await wfTool.execute({ action: 'resume', id: wfId }, { agent: { id: 'm1' } }), /now active/)
  assert.equal(schedule.tasks.get(schedEntry.id).status, 'active')

  const runNow = await wfTool.execute({ action: 'run_now', id: wfId }, { agent: { id: 'm1' } })
  assert.match(runNow, /Dispatched scheduled workflow/)
  await waitUntil(() => rt.scheduledWorkflows.listWorkflows()[0]?.runCount === 2, 5000)

  const epList = (await callEndpoint('ctrl-scheduled-workflows')).value
  assert.equal(epList.workflows.length, 1)
  assert.equal(epList.workflows[0].runCount, 2)

  assert.match(await wfTool.execute({ action: 'delete', id: wfId }, { agent: { id: 'm1' } }), /Deleted scheduled workflow/)
  assert.equal(schedule.tasks.size, 0)
  assert.equal(rt.scheduledWorkflows.listWorkflows().length, 0)
})

test('read paths for scheduled workflows preserve lazy tickets.sqlite invariant when empty', async (t) => {
  const { home, rt, callEndpoint } = setupCtrlHarness(t, { withSchedule: false })
  await rt.load()

  const wfTool = rt.teamTools.find(item => item.name === 'ctrl_workflow_schedule')
  assert.equal(await wfTool.execute({ action: 'list' }, { agent: { id: 'm1' } }), 'No scheduled workflows configured.')

  const wf = (await callEndpoint('ctrl-workflows')).value
  assert.deepEqual(wf.scheduledWorkflows, [])

  const sw = (await callEndpoint('ctrl-scheduled-workflows')).value
  assert.deepEqual(sw.workflows, [])

  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
})
