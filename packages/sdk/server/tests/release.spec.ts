import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { HarnessSdkJsonRpcServer } from '../src/server.ts'

async function setup() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter(Array.from({ length: 6 }, () => textResponse('answer'))))
  const server = new HarnessSdkJsonRpcServer(ctx, {
    request: () => Promise.reject(new Error('unexpected client request')), notify: () => {},
  })
  await server.initialize({ cwd: process.cwd(), provider: 'mock', model: 'mock' })
  return { ctx, server }
}
const sid = (value: string) => brandString<SessionId>(value)
const prompt = (server: HarnessSdkJsonRpcServer, sessionId: string) =>
  server.handleRequest('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text: 'hello' }] })
const release = (server: HarnessSdkJsonRpcServer, sessionId: string) =>
  server.handleRequest('session/release', { sessionId })

describe('SDK session release', () => {
  it('disposes one idle agent, preserves other sessions and permits reopening', async () => {
    const { ctx, server } = await setup()
    try {
      await prompt(server, 'one')
      await server.wait({ sessionId: 'one' })
      await prompt(server, 'two')
      await server.wait({ sessionId: 'two' })
      const first = ctx.agents.get(sid('one'))
      const other = ctx.agents.get(sid('two'))
      await expect(release(server, 'one')).resolves.toEqual({})
      expect(ctx.agents.get(sid('one'))).toBeUndefined()
      expect(ctx.agents.get(sid('two'))).toBe(other)
      await prompt(server, 'one')
      await server.wait({ sessionId: 'one' })
      expect(ctx.agents.get(sid('one'))).not.toBe(first)
      await expect(release(server, 'unknown')).resolves.toEqual({})
    } finally {
      await server.shutdown()
      await ctx.fiber.dispose()
    }
  })

  it('rejects an active turn and releases it only after the agent becomes idle', async () => {
    const { ctx, server } = await setup()
    const entered = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    ctx.on('agent/pre-step', async (_event, next) => {
      entered.resolve()
      await proceed.promise
      return next()
    })
    try {
      await prompt(server, 'active')
      await entered.promise
      await expect(release(server, 'active')).rejects.toThrow('busy')
      expect(ctx.agents.get(sid('active'))).toBeDefined()
      proceed.resolve()
      await server.wait({ sessionId: 'active' })
      await expect(release(server, 'active')).resolves.toEqual({})
      expect(ctx.agents.get(sid('active'))).toBeUndefined()
    } finally {
      proceed.resolve()
      await server.shutdown()
      await ctx.fiber.dispose()
    }
  })

  it('reports disposal failure but removes a fully detached record', async () => {
    const { ctx, server } = await setup()
    const create = ctx.agents.create.bind(ctx.agents)
    vi.spyOn(ctx.agents, 'create').mockImplementation(async options => {
      const handle = await create(options)
      return {
        agent: handle.agent,
        dispose: async () => {
          await handle.dispose()
          throw new Error('dispose failed after detaching')
        },
      }
    })
    try {
      await prompt(server, 'detached')
      await server.wait({ sessionId: 'detached' })
      await expect(release(server, 'detached')).rejects.toThrow('dispose failed after detaching')
      expect(ctx.agents.get(sid('detached'))).toBeUndefined()
      expect(ctx.sessions.get(sid('detached'))).toBeUndefined()
      await expect(release(server, 'detached')).resolves.toEqual({})
    } finally {
      await server.shutdown()
      await ctx.fiber.dispose()
    }
  })

  it('rejects release during creation and disallows reopening during disposal', async () => {
    const { ctx, server } = await setup()
    const opening = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const closing = Promise.withResolvers<void>()
    const disposeEntered = Promise.withResolvers<void>()
    const create = ctx.agents.create.bind(ctx.agents)
    vi.spyOn(ctx.agents, 'create').mockImplementation(async options => {
      entered.resolve()
      await opening.promise
      const handle = await create(options)
      return {
        agent: handle.agent,
        dispose: async () => {
          disposeEntered.resolve()
          await closing.promise
          await handle.dispose()
        },
      }
    })
    try {
      const running = prompt(server, 'one')
      await entered.promise
      await expect(release(server, 'one')).rejects.toThrow('busy')
      opening.resolve()
      await running
      await server.wait({ sessionId: 'one' })
      const pending = release(server, 'one')
      await disposeEntered.promise
      await expect(prompt(server, 'one')).rejects.toThrow('closing')
      closing.resolve()
      await pending
    } finally {
      opening.resolve()
      closing.resolve()
      await server.shutdown()
      await ctx.fiber.dispose()
    }
  })
})
