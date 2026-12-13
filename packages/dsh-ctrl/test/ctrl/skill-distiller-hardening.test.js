import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../../index.js'
import { containsSensitiveContent, mergeSkillIncremental } from '../../src/host/ctrl/skill-distiller.js'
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

function setupHarness(t, { ctrlConfig = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-distill-harden-'))
  const teamWorkspace = join(home, 'workspace')
  mkdirSync(teamWorkspace, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, workspaceId: 'ws-team' }))

  const ctx = fakeContext({
    services: {
      agentPresets: { list: async () => [{ id: 'standard' }] },
      agents: { list: () => [], get: () => undefined },
    },
  })
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  Object.assign(ctx, {
    workspaceRegistry: {
      get: () => ({ id: 'ws-team', path: teamWorkspace }),
      resolveByPath: async () => ({ id: 'ws-team', path: teamWorkspace }),
      create: async path => ({ id: 'ws-2', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's-1' }),
      resolveAgent: async () => ({ agent: undefined }),
      selectModel: async () => ({ selected: { provider: 'deepseek', model: 'deepseek-chat' } }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  const rt = createRuntime(ctx, {
    home,
    memory: false,
    ctrl: { effectPollMs: 50, ...ctrlConfig },
  })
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

  return { home, rt, callEndpoint }
}

function makeDoneTicket(store, { title, goal, acceptance = 'cmd: npm test', ownerBotId = 'b2', error = '' } = {}) {
  const created = store.create({
    title,
    goal,
    acceptance,
    ownerBotId,
    createdByBotId: 'm1',
    status: 'review',
  })
  if (error) {
    const asg = store.createAssignment({
      ticketId: created.id,
      triggerKind: 'manual',
      prompt: 'Run task',
    })
    store.startAssignment(asg.id, { workerSessionId: 'wk-1' })
    store.completeAssignment(asg.id, {
      reportStatus: 'blocked',
      error,
      stepCount: 3,
    })
  }
  return store.update(created.id, { status: 'done' })
}

test('skill distiller rejects pure-error low-signal tickets and secret payloads while preserving force override', async (t) => {
  const { rt } = setupHarness(t)
  await rt.load()
  const store = rt.openTicketStore()

  // Pure error with no acceptance/artifacts and empty summary -> LOW_SIGNAL
  const errOnly = makeDoneTicket(store, {
    title: 'Inspect intermittent crash',
    goal: 'Investigate random worker failure during batch run',
    acceptance: '',
    error: 'ENOENT: file missing',
  })
  const errRes = rt.skillDistiller.distillCompletedTicket({ ticket: errOnly, reportSummary: '' })
  assert.equal(errRes.distilled, false)
  assert.equal(errRes.reason, 'LOW_SIGNAL')

  // Raw stack-trace dump summary with no acceptance -> LOW_SIGNAL
  const stackOnly = makeDoneTicket(store, {
    title: 'Debug stack failure',
    goal: 'Capture stack trace from broken local runner script',
    acceptance: '',
    error: 'initial fail',
  })
  const stackRes = rt.skillDistiller.distillCompletedTicket({
    ticket: stackOnly,
    reportSummary: 'TypeError: Cannot read properties of undefined\n    at runStep (d:/app/index.js:12:5)',
  })
  assert.equal(stackRes.distilled, false)
  assert.equal(stackRes.reason, 'LOW_SIGNAL')

  // Secret detection
  assert.equal(containsSensitiveContent('http://127.0.0.1:3085/?token=abc123456789'), true)
  assert.equal(containsSensitiveContent('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), true)
  assert.equal(containsSensitiveContent('sk-1234567890abcdef123456'), true)
  assert.equal(containsSensitiveContent('Normal verification report without secrets'), false)

  const secretTicket = makeDoneTicket(store, {
    title: 'Deploy gateway check',
    goal: 'Check gateway endpoint health and document verification steps',
    acceptance: 'cmd: curl http://localhost:3085/health',
  })
  const secretRes = rt.skillDistiller.distillCompletedTicket({
    ticket: secretTicket,
    reportSummary: 'Used token sk-1234567890abcdef123456 during check',
  })
  assert.equal(secretRes.distilled, false)
  assert.equal(secretRes.reason, 'LOW_SIGNAL_SECRET')

  // force=true bypasses low-signal & secret filters
  const forced = rt.skillDistiller.distillCompletedTicket({
    ticket: errOnly,
    reportSummary: 'Recovered manually after recreating missing directory',
    force: true,
  })
  assert.equal(forced.distilled, true)
})

test('skill distiller enforces gentle 2h rate-limit cooldown and 7d non-permanent declined cooldown', async (t) => {
  const { home, rt, callEndpoint } = setupHarness(t)
  await rt.load()

  // Lazy tickets.sqlite check on recordDeclined when store not created yet
  rt.skillDistiller.recordDeclined({ eventSource: 'skill-distiller', skillPayload: { name: 'noop', triggers: [] } })
  assert.equal(existsSync(join(home, 'tickets.sqlite')), false)

  const store = rt.openTicketStore()
  const t0 = Date.parse('2026-12-13T10:00:00Z')

  // 1st coding ticket succeeds
  const t1 = makeDoneTicket(store, {
    title: 'Lint Package Alpha',
    goal: 'Run test and lint verification suite on package alpha cleanly',
  })
  const res1 = rt.skillDistiller.distillCompletedTicket({ ticket: t1, now: t0 })
  assert.equal(res1.distilled, true)

  // 2nd coding ticket by same bot within 2h -> COOLDOWN
  const t2 = makeDoneTicket(store, {
    title: 'Build Package Beta',
    goal: 'Run test and build verification suite on package beta cleanly',
  })
  const res2 = rt.skillDistiller.distillCompletedTicket({ ticket: t2, now: t0 + 30 * 60_000 })
  assert.equal(res2.distilled, false)
  assert.equal(res2.reason, 'COOLDOWN')
  assert.ok(res2.retryAfterMs > 0)

  // Different direction (research) by same bot passes without waiting for coding cooldown
  const tResearch = makeDoneTicket(store, {
    title: 'Research Upstream Cache',
    goal: 'Investigate and audit upstream cache eviction behavior in detail',
    acceptance: 'file_nonempty: notes.md',
  })
  const resResearch = rt.skillDistiller.distillCompletedTicket({ ticket: tResearch, now: t0 + 31 * 60_000 })
  assert.equal(resResearch.distilled, true)

  // Dismissing 1st card triggers 7d declined cooldown (not permanent)
  await callEndpoint('ctrl-decision-resolve', { id: res1.card.id, optionId: 'dismiss' })

  const t1Repeat = makeDoneTicket(store, {
    title: 'Lint Package Alpha',
    goal: 'Run test and lint verification suite on package alpha cleanly again',
  })
  const blockedByDecline = rt.skillDistiller.distillCompletedTicket({
    ticket: t1Repeat,
    now: t0 + 3 * 60 * 60_000, // past 2h rate cooldown, still within 7d decline cooldown
  })
  assert.equal(blockedByDecline.distilled, false)
  assert.equal(blockedByDecline.reason, 'DECLINED_COOLDOWN')

  // force=true bypasses declined cooldown
  const forcedRepeat = rt.skillDistiller.distillCompletedTicket({
    ticket: t1Repeat,
    now: t0 + 3 * 60 * 60_000,
    force: true,
  })
  assert.equal(forcedRepeat.distilled, true)

  // After 7 days, declined cooldown expires cleanly (no permanent block)
  const t1WeekLater = makeDoneTicket(store, {
    title: 'Lint Package Alpha',
    goal: 'Run test and lint verification suite on package alpha cleanly after week',
  })
  const resAfterWeek = rt.skillDistiller.distillCompletedTicket({
    ticket: t1WeekLater,
    now: Date.now() + 8 * 24 * 60 * 60_000,
  })
  assert.equal(resAfterWeek.distilled, true)
})

test('incremental update matches user skills conservatively, preserves manual edits, enforces baseHash lock, and supports save_skill_new', async (t) => {
  const { home, rt, callEndpoint } = setupHarness(t)
  await rt.load()

  // Seed a hand-customized user skill and a bundled skill lookalike check
  const savedInit = rt.ctrlSkills.saveUserSkill({
    name: 'release-checklist',
    description: 'Standard release checklist for monorepo packages',
    triggers: ['release-checklist', 'verify-all', 'monorepo', 'release', 'checks'],
    directions: ['coding'],
    tags: ['distilled', 'manual-curated'],
    content: [
      '# Release Checklist',
      '',
      '## When to Use',
      'Always keep this custom note verbatim.',
      '',
      '## Pitfalls & Recovery Notes',
      '- Existing pitfall note',
      '',
      '## Deterministic Verification Checklist',
      '- cmd: npm run verify',
    ].join('\n'),
  })
  assert.equal(savedInit.ok, true)

  const store = rt.openTicketStore()
  const t0 = Date.parse('2026-12-13T12:00:00Z')

  // Ticket with different slug but same direction ('coding') and high trigger overlap (verify-all, monorepo)
  const overlapTicket = makeDoneTicket(store, {
    title: 'Verify Monorepo Release Verify-All',
    goal: 'Run verify-all checks on monorepo before release and capture script pitfalls',
    acceptance: 'cmd: node scripts/verify-all.mjs',
    error: 'Forgot build:client:check on first attempt',
  })

  const updateRes = rt.skillDistiller.distillCompletedTicket({
    ticket: overlapTicket,
    reportSummary: 'Verified verify-all script cleanly.',
    now: t0,
  })
  assert.equal(updateRes.distilled, true)
  assert.equal(updateRes.mode, 'update')
  assert.match(updateRes.card.title, /^\[技能更新\] release-checklist/)
  assert.deepEqual(updateRes.card.options.map(o => o.action), ['save_skill', 'save_skill_new', 'dismiss'])

  // Simulate concurrent external edit -> baseHash mismatch throws bot/conflict
  const skillFilePath = join(home, 'skills', 'release-checklist', 'SKILL.md')
  const beforeConcurrent = readFileSync(skillFilePath, 'utf8')
  writeFileSync(skillFilePath, `${beforeConcurrent}\n<!-- manual concurrent edit -->\n`, 'utf8')

  const conflictOut = await callEndpoint('ctrl-decision-resolve', {
    id: updateRes.card.id,
    optionId: 'save_skill',
  })
  assert.equal(conflictOut.ok, false)

  // Choosing save_skill_new succeeds without touching the concurrently edited skill
  const saveNewOut = (await callEndpoint('ctrl-decision-resolve', {
    id: updateRes.card.id,
    optionId: 'save_skill_new',
  })).value
  assert.equal(saveNewOut.ok, true)
  assert.equal(saveNewOut.action, 'save_skill_new')
  assert.notEqual(saveNewOut.skill.slug, 'release-checklist')
  assert.ok(existsSync(join(home, 'skills', saveNewOut.skill.slug, 'SKILL.md')))

  // Now test real incremental update (without concurrent modification)
  const freshTicket = makeDoneTicket(store, {
    title: 'Release Checklist',
    goal: 'Update release-checklist with new staging smoke pitfall and check',
    acceptance: 'cmd: npm run smoke-staging',
    error: 'Missed staging env var on retry',
  })
  const freshUpdate = rt.skillDistiller.distillCompletedTicket({
    ticket: freshTicket,
    now: t0 + 3 * 60 * 60_000,
  })
  assert.equal(freshUpdate.distilled, true)
  assert.equal(freshUpdate.mode, 'update')

  const resolvedUpdate = (await callEndpoint('ctrl-decision-resolve', {
    id: freshUpdate.card.id,
    optionId: 'save_skill',
  })).value
  assert.equal(resolvedUpdate.ok, true)
  assert.equal(resolvedUpdate.action, 'save_skill')
  assert.equal(resolvedUpdate.mode, 'update')

  const updatedMd = readFileSync(skillFilePath, 'utf8')
  assert.match(updatedMd, /Always keep this custom note verbatim\./)
  assert.match(updatedMd, /<!-- manual concurrent edit -->/)
  assert.match(updatedMd, /Existing pitfall note/)
  assert.match(updatedMd, /Missed staging env var on retry/)
  assert.match(updatedMd, /cmd: npm run smoke-staging/)

  // Re-running identical content yields no delta -> ALREADY_COVERED
  const dupTicket = makeDoneTicket(store, {
    title: 'Release Checklist',
    goal: 'Update release-checklist with new staging smoke pitfall and check',
    acceptance: 'cmd: npm run smoke-staging',
    error: 'Missed staging env var on retry',
  })
  const dupRes = rt.skillDistiller.distillCompletedTicket({
    ticket: dupTicket,
    now: t0 + 6 * 60 * 60_000,
  })
  assert.equal(dupRes.distilled, false)
  assert.equal(dupRes.reason, 'ALREADY_COVERED')

  // Never matches bundled skills ('scheduled-routines')
  const bundledLookalike = makeDoneTicket(store, {
    title: 'Scheduled Routines',
    goal: 'Run scheduled-routines smoke check with explicit verification',
    acceptance: 'cmd: echo ok',
  })
  const bundledRes = rt.skillDistiller.distillCompletedTicket({
    ticket: bundledLookalike,
    now: t0 + 9 * 60 * 60_000,
  })
  assert.equal(bundledRes.distilled, true)
  assert.equal(bundledRes.mode, 'create')

  // Direct mergeSkillIncremental unit check preserves unknown headings
  const merged = mergeSkillIncremental(
    {
      content: '## Custom Notes\nKeep me\n\n## Pitfalls & Recovery Notes\n- No prior rejections or recovery incidents recorded.',
      triggers: ['a'],
      directions: ['coding'],
      tags: ['distilled'],
    },
    {
      content: '## Pitfalls & Recovery Notes\n- New pitfall',
      triggers: ['a', 'b'],
      directions: ['coding'],
      tags: ['distilled', 'ticket-t1'],
    },
  )
  assert.equal(merged.hasDelta, true)
  assert.match(merged.content, /## Custom Notes\nKeep me/)
  assert.equal(merged.content.includes('No prior rejections'), false)
  assert.match(merged.content, /- New pitfall/)
})
