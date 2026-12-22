import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistryPlugin from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'

// Deep View registers show_view globally for plain sessions; ds-bot registers its
// own in the agent scope of every session it owns, and the scoped one wins.
const tool = (description) => defineTool({
  name: 'show_view',
  description,
  parameters: { type: 'object', additionalProperties: true },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute: async () => description,
})

const setup = async (t, run) => {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistryPlugin)
  t.after(async () => ctx.fiber.dispose())
  const plugin = { inject: ['tools'], apply: inner => run(inner.tools, inner) }
  await ctx.plugin(plugin)
}

test('a scoped show_view shadows the global one inside a Bot session', async t => {
  await setup(t, (tools, ctx) => {
    tools.register(tool('global'))

    const bot = {}
    const scope = createScope(ctx, bot)
    t.after(async () => scope.dispose())
    scope.ctx.tools.register(tool('bot'))

    assert.equal(tools.get('show_view', bot)?.description, 'bot', 'Bot agent sees its own definition')
    assert.equal(tools.getAll(bot).find(def => def.name === 'show_view')?.description, 'bot')

    const stranger = {}
    assert.equal(tools.get('show_view', stranger)?.description, 'global', 'other agents keep the global one')
    assert.equal(tools.getAll(stranger).find(def => def.name === 'show_view')?.description, 'global')
    assert.equal(tools.get('show_view')?.description, 'global', 'an unscoped lookup is global too')
  })
})

test('without a global show_view a non-Bot agent has none', async t => {
  await setup(t, (tools, ctx) => {
    const bot = {}
    const scope = createScope(ctx, bot)
    t.after(async () => scope.dispose())
    scope.ctx.tools.register(tool('bot'))

    const stranger = {}
    assert.equal(tools.get('show_view', stranger), undefined, 'no global, no tool outside the Bot scope')
    assert.equal(tools.get('show_view', bot)?.description, 'bot')
  })
})
