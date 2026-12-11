import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { BUNDLED_RANK, PROVIDER, USER_RANK, normalizeSkillSlug, parseSkillMarkdown } from '../../src/host/ctrl/skills.js'
import { fakeContext } from '../fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Worker', role: 'Dev', instructions: '', createdAt: 2 },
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

test('ctrl/skills registers bundled SOP skills with progressive provider and respects lazy tickets.sqlite', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-skills-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const registeredFactories = []
  const ctx = fakeContext({
    services: {
      skills: {
        registerProvider(factory) {
          registeredFactories.push(factory)
          return () => {}
        },
      },
    },
  })
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  assert.ok(rt.ctrlSkills)
  assert.equal(registeredFactories.length, 1)
  const provider = registeredFactories[0]()
  assert.equal(provider.name, PROVIDER)

  const list = await provider.list()
  assert.deepEqual(
    list.map(item => item.name),
    ['event-wake-and-prework', 'scheduled-routines', 'ticket-dispatch-sop'],
  )
  for (const item of list) {
    assert.equal(item.source, 'bundled')
    assert.equal(item.rank, BUNDLED_RANK)
    assert.ok(item.description.length > 0)
    assert.equal(item.content, undefined)
    const full = await provider.get(item)
    assert.ok(full.content.length > 80)
  }

  // Lazy sqlite invariant must hold
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)
})

test('user skills persist atomically, override bundled skills, and enforce slug safety', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-user-skills-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  assert.equal(normalizeSkillSlug('  Release Check_v2! '), 'release-check-v2')

  assert.throws(
    () => rt.ctrlSkills.saveUserSkill({ name: '../escape', description: 'bad', content: 'bad' }),
    /Invalid skill/,
  )
  assert.throws(
    () => rt.ctrlSkills.saveUserSkill({ name: 'bad/slash', description: 'bad', content: 'bad' }),
    /Invalid skill/,
  )

  const saved = rt.ctrlSkills.saveUserSkill({
    name: 'ticket-dispatch-sop',
    description: 'User customized dispatch SOP',
    triggers: ['dispatch', 'custom'],
    directions: ['coding'],
    tags: ['custom'],
    content: '# Custom SOP\nAlways run unit tests first.',
  })
  assert.equal(saved.ok, true)
  assert.ok(existsSync(saved.path))

  const dup = rt.ctrlSkills.saveUserSkill({
    name: 'ticket-dispatch-sop',
    description: 'Duplicate',
    content: 'Should not overwrite',
  })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'ALREADY_EXISTS')

  const overridden = rt.ctrlSkills.listSkills().find(s => s.name === 'ticket-dispatch-sop')
  assert.equal(overridden.source, 'user')
  assert.equal(overridden.rank, USER_RANK)
  assert.equal(rt.ctrlSkills.getSkill('ticket-dispatch-sop').content, '# Custom SOP\nAlways run unit tests first.')

  // Corrupted user SKILL.md does not crash listSkills
  const brokenDir = join(home, 'skills', 'broken-skill')
  mkdirSync(brokenDir, { recursive: true })
  writeFileSync(join(brokenDir, 'SKILL.md'), 'not valid frontmatter', 'utf8')
  assert.ok(rt.ctrlSkills.listSkills().length >= 3)

  const parsed = parseSkillMarkdown(
    '---\nname: sample\ndescription: Short desc\ntriggers: [alpha, beta]\n---\nBody line\n',
  )
  assert.deepEqual(parsed.triggers, ['alpha', 'beta'])

  const del = rt.ctrlSkills.deleteUserSkill('ticket-dispatch-sop')
  assert.equal(del.ok, true)
  assert.equal(del.deleted, true)
  assert.equal(rt.ctrlSkills.listSkills().find(s => s.name === 'ticket-dispatch-sop').source, 'bundled')
})

test('resolveSkillsForWorker selects explicit and matched skills within budget and skips unrelated tasks', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-skill-resolve-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memory: false })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const unrelated = rt.ctrlSkills.resolveSkillsForWorker({
    matchText: 'Say hello to the user and summarize lunch options.',
  })
  assert.equal(unrelated.matched.length, 0)
  assert.equal(unrelated.text, '')

  const matched = rt.ctrlSkills.resolveSkillsForWorker({
    explicitNames: ['scheduled-routines', 'unknown-skill'],
    direction: 'coding',
    matchText: 'Create ticket acceptance check',
    maxSkills: 2,
    maxChars: 3500,
  })
  assert.equal(matched.matched[0].name, 'scheduled-routines')
  assert.equal(matched.matched[0].reason, 'explicit')
  assert.equal(matched.matched.length, 2)
  assert.ok(matched.text.length <= 3500)
})

test('ticket_dispatch equips Worker prompt with explicit skills without breaking lazy sqlite', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-skill-dispatch-'))
  const teamWorkspace = join(home, 'workspace')
  mkdirSync(teamWorkspace, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, workspaceId: 'ws-team' }))

  const workspaces = new Map([['ws-team', { id: 'ws-team', path: teamWorkspace }]])
  const liveAgents = new Map()
  const workerPrompts = []
  let rt

  const ctx = fakeContext({
    services: {
      agentPresets: { list: async () => [{ id: 'standard' }] },
      agents: {
        list: () => [...liveAgents.values()],
        get: id => liveAgents.get(id),
      },
    },
  })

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
        if (sessionId === 'm1' || sessionId === 'b2') return
        const text = typeof message === 'string'
          ? message
          : (Array.isArray(message?.content) ? message.content.map(part => part?.text ?? '').join('\n') : String(message ?? ''))
        workerPrompts.push(text)
        busy = true
        queueMicrotask(() => {
          void (async () => {
            try {
              const reportTool = scoped.get('ticket_report') ?? rt.teamTools.find(item => item.name === 'ticket_report')
              await reportTool.execute({ status: 'review', summary: 'Done with SOP' }, { agent, name: 'ticket_report', callId: 'c1' })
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

  rt = createRuntime(ctx, { home, memory: false, ctrl: { effectPollMs: 50 } })
  rt.desiredModel = async () => 'deepseek/deepseek-chat'
  rt.ensureCapabilities = async () => {}
  rt.deliver = async () => 'ex-1'

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const createTool = rt.teamTools.find(item => item.name === 'ticket_create')
  const dispatchTool = rt.teamTools.find(item => item.name === 'ticket_dispatch')

  const createOut = await createTool.execute(
    { title: 'SOP Task', goal: 'Run a test task using explicit skills' },
    { agent: { id: 'm1' } },
  )
  const idMatch = /(tkt-[a-f0-9]+)/.exec(createOut)
  assert.ok(idMatch)

  await dispatchTool.execute(
    { id: idMatch[1], prompt: 'Execute task', skills: ['ticket-dispatch-sop'] },
    { agent: { id: 'm1' } },
  )

  await waitUntil(() => rt.openTicketStore().get(idMatch[1])?.status === 'review', 5000)
  assert.equal(workerPrompts.length, 1)
  assert.match(workerPrompts[0], /## Applicable Skills & SOP/)
  assert.match(workerPrompts[0], /### Skill: ticket-dispatch-sop \(bundled\)/)
})
