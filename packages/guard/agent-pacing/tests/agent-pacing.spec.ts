import { describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as AgentPacing from '@deepseek-ai/dsh-agent-pacing'
import type { Config } from '@deepseek-ai/dsh-agent-pacing'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

/**
 * Behaviour suite for the pacing guards, driven through a real agent loop
 * against a scripted mock adapter. Each describe block corresponds to one of
 * the five failures the package exists for.
 */

/** Boot the core spine, the guard, and fixture tools standing in for the real ones. */
async function harness(config: Config = {}): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPacing, config)
  onTestFinished(async () => { await ctx.fiber.dispose() })

  // Stands in for `read`: its output size is the caller's choice, so a test
  // can spend the read budget in one call.
  ctx.tools.register(defineContentToolFixture({
    name: 'read',
    description: 'read a file',
    parameters: { file_path: { type: 'string' }, bytes: { type: 'number' } },
    async execute(args) {
      return [{ type: 'text', text: 'x'.repeat(typeof args.bytes === 'number' ? args.bytes : 10) }]
    },
  }))
  ctx.tools.register(defineContentToolFixture({
    name: 'bash',
    description: 'run a command',
    parameters: { command: { type: 'string', required: true } },
    async execute() { return [{ type: 'text', text: 'command output' }] },
  }))
  // Not in `readTools`, so it advances the call count without intake pressure.
  ctx.tools.register(defineContentToolFixture({
    name: 'write',
    description: 'write a file',
    parameters: {},
    async execute() { return [{ type: 'text', text: 'written' }] },
  }))
  let spawned = 0
  ctx.tools.register(defineTool({
    name: 'subagent',
    description: 'delegate',
    parameters: {
      description: { type: 'string', required: true },
      prompt: { type: 'string', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'activation' },
          name: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
    },
    async execute() {
      spawned += 1
      return { kind: 'activation' as const, name: `agent-${spawned}` }
    },
  }))
  return ctx
}

function waitForIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') { dispose(); resolve() }
    })
  })
}

async function run(ctx: Context, adapter: MockAdapter, id = 'a1'): Promise<Agent> {
  ctx.llm.registerAdapter(['mock'], adapter)
  const agent = await ctx.agentLoop.create(brandString<SessionId>(id), { provider: 'mock', model: 'mock' })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
  await waitForIdle(ctx, agent)
  return agent
}

/** Every note this guard injected into the agent's log, as text plus summary. */
function notes(agent: Agent): { text: string; summary: unknown }[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'user/message'> =>
      event.type === 'user/message' && event.data.source.kind === 'agent-pacing')
    .map(event => ({
      text: event.data.content.map(block => block.type === 'text' ? block.text : '').join(''),
      summary: 'summary' in event.data.source ? event.data.source.summary : undefined,
    }))
}

/** Every tool result the agent saw, as its rendered text plus whether it failed. */
function results(agent: Agent): { text: string; isError: boolean }[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result')
    .map(event => ({
      text: event.data.message.content.map(block => block.type === 'text' ? block.text : '').join(''),
      isError: event.data.message.isError === true,
    }))
}

const reads = (count: number, bytes = 10): ReturnType<typeof toolCallResponse>[] =>
  Array.from({ length: count }, (_, index) => toolCallResponse(`c${index}`, 'read', { file_path: `f${index}`, bytes }))

describe('the interim-synthesis checkpoint', () => {
  it('arrives at the configured call count and asks the three questions', async () => {
    const ctx = await harness({ checkpointEveryCalls: 3, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([...reads(4), textResponse('done')]))

    const found = notes(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.summary).toBe('checkpoint at 3 calls')
    expect(found[0]!.text).toContain('3 tool calls so far')
    expect(found[0]!.text).toContain('what you have established')
    expect(found[0]!.text).toContain('what is still open')
    expect(found[0]!.text).toContain('still worth following')
  })

  it('repeats at every multiple, so a long run keeps being asked', async () => {
    const ctx = await harness({ checkpointEveryCalls: 2, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([...reads(6), textResponse('done')]))
    expect(notes(agent).map(note => note.summary))
      .toEqual(['checkpoint at 2 calls', 'checkpoint at 4 calls', 'checkpoint at 6 calls'])
  })

  it('is off at 0', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([...reads(8), textResponse('done')]))
    expect(notes(agent)).toHaveLength(0)
  })

  it('counts each agent separately, so a sub-agent is paced like its lead', async () => {
    // The guard keys on the calling Agent, not on the root, so a second agent
    // in the same context earns its own checkpoint at its own count.
    const ctx = await harness({ checkpointEveryCalls: 2, readBudgetTokens: 0, contextFractionBudget: 0 })
    const adapter = new MockAdapter([
      ...reads(2), textResponse('lead done'),
      ...reads(2), textResponse('child done'),
    ])
    const lead = await run(ctx, adapter, 'lead')
    const child = await ctx.agentLoop.create(brandString<SessionId>('child'), { provider: 'mock', model: 'mock' })
    child.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, child)

    expect(notes(lead).map(note => note.summary)).toEqual(['checkpoint at 2 calls'])
    expect(notes(child).map(note => note.summary)).toEqual(['checkpoint at 2 calls'])
  })
})

describe('the read budget', () => {
  it('asks for a synthesis once intake passes the budget', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([...reads(1, 400), textResponse('done')]))

    const found = notes(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.text).toContain('100 tokens of tool output')
    expect(found[0]!.text).toContain('Write down what you have established')
  })

  it('then refuses a further read, naming the way out', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([
      ...reads(1, 400),
      toolCallResponse('c9', 'read', { file_path: 'again' }),
      textResponse('done'),
    ]))

    const refused = results(agent).filter(result => result.isError)
    expect(refused).toHaveLength(1)
    expect(refused[0]!.text).toContain('Read budget reached')
    expect(refused[0]!.text).toContain('the budget extends by another block')
  })

  it('does not refuse a tool outside readTools, so the agent can still act', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([
      ...reads(1, 400),
      toolCallResponse('c9', 'write', {}),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })

  it('gives way after the configured refusals rather than deadlocking', async () => {
    const ctx = await harness({
      checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0, maxConsecutiveDenials: 1,
    })
    const agent = await run(ctx, new MockAdapter([
      ...reads(1, 400),
      toolCallResponse('c8', 'read', { file_path: 'again' }),
      toolCallResponse('c9', 'read', { file_path: 'again' }),
      textResponse('done'),
    ]))
    // The first further read is refused; the second is allowed through.
    expect(results(agent).map(result => result.isError)).toEqual([false, true, false])
  })

  it('accepts a written synthesis and extends the budget by one block', async () => {
    const ctx = await harness({
      checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0, synthesisMinChars: 20,
    })
    const agent = await run(ctx, new MockAdapter([
      ...reads(1, 400),
      // A step that writes a real paragraph and calls no reader clears the block.
      textResponse('What I have established so far: the resize path leaks a page.'),
      toolCallResponse('c9', 'read', { file_path: 'again' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })

  it('does not accept a short preamble that keeps reading as a synthesis', async () => {
    const ctx = await harness({
      checkpointEveryCalls: 0, readBudgetTokens: 100, contextFractionBudget: 0, synthesisMinChars: 20,
    })
    const agent = await run(ctx, new MockAdapter([
      ...reads(1, 400),
      toolCallResponse('c9', 'read', { file_path: 'again' }, 'Let me look at one more file to be sure of this.'),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(1)
  })

  it('is off at 0 on both axes', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([...reads(1, 400_000), textResponse('done')]))
    expect(notes(agent)).toHaveLength(0)
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })
})

describe('steering file reads to the read tool', () => {
  it('refuses a bash command that only reads a file, naming the read call', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'cat -n src/agent.ts | sed -n 400,600p' }),
      textResponse('done'),
    ]))

    const refused = results(agent).filter(result => result.isError)
    expect(refused).toHaveLength(1)
    expect(refused[0]!.text).toContain('read({ file_path: "src/agent.ts" })')
    expect(refused[0]!.text).toContain('bash output is truncated')
  })

  it('leaves a bash command that filters or aggregates alone', async () => {
    const ctx = await harness({ checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'cat access.log | grep ERROR' }),
      toolCallResponse('c2', 'bash', { command: 'git log --oneline -20' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })

  it('warns instead of refusing when configured to', async () => {
    const ctx = await harness({
      checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0, bashFileReads: 'warn',
    })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'cat src/agent.ts' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
    expect(notes(agent)[0]!.text).toContain('That was a file read through bash')
  })

  it('is off when configured off', async () => {
    const ctx = await harness({
      checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0, bashFileReads: 'off',
    })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'bash', { command: 'cat src/agent.ts' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
    expect(notes(agent)).toHaveLength(0)
  })
})

describe('sub-agent scope ownership', () => {
  const base = { checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 } satisfies Config

  it('refuses a second sub-agent for an area one already owns, and shows the table', async () => {
    const ctx = await harness(base)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'sweep it' }),
      toolCallResponse('c2', 'subagent', { description: 'audit netdev drivers', prompt: 'sweep it' }),
      textResponse('done'),
    ]))

    const refused = results(agent).filter(result => result.isError)
    expect(refused).toHaveLength(1)
    expect(refused[0]!.text).toContain('already owned by agent-1')
    expect(refused[0]!.text).toContain('- netdev subsystem — agent-1')
    expect(refused[0]!.text).toContain('Two sub-agents on one area')
  })

  it('allows a genuinely different area and shows the lead what is claimed', async () => {
    const ctx = await harness(base)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      toolCallResponse('c2', 'subagent', { description: 'iommu page tables', prompt: 'go' }),
      textResponse('done'),
    ]))

    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
    const table = notes(agent).at(-1)!
    expect(table.summary).toBe('2 areas claimed')
    expect(table.text).toContain('- netdev subsystem — agent-1')
    expect(table.text).toContain('- iommu page tables — agent-2')
  })

  it('warns instead of refusing when configured to', async () => {
    const ctx = await harness({ ...base, duplicateScopes: 'warn' })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      toolCallResponse('c2', 'subagent', { description: 'audit netdev drivers', prompt: 'go' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
    expect(notes(agent).at(-1)!.text).toContain('overlaps the area agent-1 already owns')
  })

  it('is off when configured off', async () => {
    const ctx = await harness({ ...base, duplicateScopes: 'off' })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      toolCallResponse('c2', 'subagent', { description: 'audit netdev drivers', prompt: 'go' }),
      textResponse('done'),
    ]))
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })

  // Item 7 of the audit: the one hit was in code two weeks old while six
  // agents swept years-stable code.
  it('offers the recent-churn recipe at the first delegation, when it can still change the picks', async () => {
    const ctx = await harness(base)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      textResponse('done'),
    ]))

    const found = notes(agent)
    expect(found).toHaveLength(1)
    expect(found[0]!.summary).toBe('route by recent churn')
    expect(found[0]!.text).toContain('git log --since=1.month --name-only --pretty=format: | sort -u')
    expect(found[0]!.text).toContain('least likely to hold a new bug')
  })

  it('offers the churn recipe once, not at every spawn', async () => {
    const ctx = await harness(base)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      toolCallResponse('c2', 'subagent', { description: 'iommu page tables', prompt: 'go' }),
      toolCallResponse('c3', 'subagent', { description: 'audio codecs', prompt: 'go' }),
      textResponse('done'),
    ]))
    expect(notes(agent).filter(note => note.summary === 'route by recent churn')).toHaveLength(1)
  })

  it('omits the churn recipe when churnRouting is false', async () => {
    const ctx = await harness({ ...base, churnRouting: false })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      textResponse('done'),
    ]))
    expect(notes(agent)).toHaveLength(0)
  })

  it('forgets the table when a new instruction arrives', async () => {
    const ctx = await harness(base)
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev subsystem', prompt: 'go' }),
      textResponse('first done'),
      toolCallResponse('c2', 'subagent', { description: 'netdev subsystem', prompt: 'go again' }),
      textResponse('second done'),
    ])
    const agent = await run(ctx, adapter)
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'now do it again' }], source: { kind: 'user' } }))
    await waitForIdle(ctx, agent)
    expect(results(agent).filter(result => result.isError)).toHaveLength(0)
  })
})

describe('never losing a sub-agent finding', () => {
  const base = { checkpointEveryCalls: 0, readBudgetTokens: 0, contextFractionBudget: 0 } satisfies Config

  /**
   * Make every delegation in this context report `closing` as its child's last
   * message. `tools/result` fires after the guard's own post-execute listener,
   * so the area claim is already recorded when the end edge arrives — the same
   * order the real manager produces, which publishes `subagent/end` only after
   * the spawning call has returned.
   */
  function finishChildrenWith(ctx: Context, closing: string): void {
    ctx.on('tools/result', (exec, result) => {
      if (exec.name !== 'subagent' || result.isError || exec.agent === undefined) return
      const child = (result.value as { name: string }).name
      ctx.emit('subagent/end', {
        runId: brandString(`run-${child}`),
        provider: 'test',
        local: true,
        parentSessionId: exec.agent.session.id,
        id: brandString<SessionId>(`child-${child}`),
        stopReason: 'completed',
        lastAssistantMessage: [{ type: 'text', text: closing }],
      })
    })
  }

  // The audit's own failure: one child found a real bug, the lead's turn ended
  // without it, and nothing noticed.
  const FINDING = 'Refcount leak at drivers/net/virtio_net.c:1842 — virtnet_rx_resize() returns without put_page().'

  it('refuses to let a lead end a turn having dropped a finding, and quotes it back', async () => {
    const ctx = await harness(base)
    finishChildrenWith(ctx, FINDING)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'sweep it' }),
      textResponse('The sweep is finished and the agents have all reported back.'),
      textResponse('The bug is the virtnet_rx_resize() refcount leak at drivers/net/virtio_net.c:1842.'),
    ]))

    const relayed = notes(agent).filter(note => String(note.summary).includes('unreported'))
    expect(relayed).toHaveLength(1)
    expect(relayed[0]!.summary).toBe('1 unreported finding')
    expect(relayed[0]!.text).toContain('did not carry 1 sub-agent report')
    expect(relayed[0]!.text).toContain('netdev drivers: Refcount leak at drivers/net/virtio_net.c:1842')
    expect(relayed[0]!.text).toContain('Fold what they found into your answer')
  })

  it('stays silent when the lead already carries the finding', async () => {
    const ctx = await harness(base)
    finishChildrenWith(ctx, FINDING)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'sweep it' }),
      textResponse('virtnet_rx_resize() leaks a page on its error path; that is the only real finding.'),
    ]))
    expect(notes(agent).filter(note => String(note.summary).includes('unreported'))).toHaveLength(0)
  })

  it('names the empty answer for what it is', async () => {
    const ctx = await harness(base)
    finishChildrenWith(ctx, FINDING)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'sweep it' }),
      textResponse(''),
      textResponse('The leak is at drivers/net/virtio_net.c:1842.'),
    ]))

    const relayed = notes(agent).filter(note => String(note.summary).includes('unreported'))
    expect(relayed[0]!.text).toContain('You ended the turn without an answer, after 1 sub-agent reported to you')
    expect(relayed[0]!.text).toContain('Write the verdict')
  })

  it('forces at most the configured number of continuations, so a stubborn lead still stops', async () => {
    const ctx = await harness({ ...base, maxForcedContinuations: 1 })
    finishChildrenWith(ctx, FINDING)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'sweep it' }),
      textResponse('All agents reported back.'),
      textResponse('Still nothing useful to add here.'),
    ]))
    expect(notes(agent).filter(note => String(note.summary).includes('unreported'))).toHaveLength(1)
  })

  // A negative is cheap to drop; only a finding is worth a forced step.
  it('does not force a continuation over a child that found nothing', async () => {
    const ctx = await harness(base)
    finishChildrenWith(ctx, 'NOTHING FOUND in the nine subsystems I was given.')
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'mig-iommu', prompt: 'sweep it' }),
      textResponse(''),
    ]))
    expect(notes(agent).filter(note => String(note.summary).includes('unreported'))).toHaveLength(0)
  })

  it('is off when relayFindings is false', async () => {
    const ctx = await harness({ ...base, relayFindings: false })
    finishChildrenWith(ctx, FINDING)
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'sweep it' }),
      textResponse(''),
    ]))
    expect(notes(agent).filter(note => String(note.summary).includes('unreported'))).toHaveLength(0)
  })

  it('reports every dropped finding when a fleet reported several', async () => {
    const ctx = await harness(base)
    let index = 0
    const closings = [
      'Leak at drivers/net/core.c:88 in netdev_run().',
      'Race at drivers/gpu/vblank.c:12 in vblank_wait().',
    ]
    ctx.on('tools/result', (exec, result) => {
      if (exec.name !== 'subagent' || result.isError || exec.agent === undefined) return
      const child = (result.value as { name: string }).name
      const closing = closings[index] ?? ''
      index += 1
      ctx.emit('subagent/end', {
        runId: brandString(`run-${child}`),
        provider: 'test',
        local: true,
        parentSessionId: exec.agent.session.id,
        id: brandString<SessionId>(`child-${child}`),
        stopReason: 'completed',
        lastAssistantMessage: [{ type: 'text', text: closing }],
      })
    })
    const agent = await run(ctx, new MockAdapter([
      toolCallResponse('c1', 'subagent', { description: 'netdev drivers', prompt: 'go' }),
      toolCallResponse('c2', 'subagent', { description: 'display pipeline', prompt: 'go' }),
      textResponse('Only the netdev_run() leak matters.'),
      textResponse('Both: netdev_run() leaks and vblank_wait() races.'),
    ]))

    const relayed = notes(agent).filter(note => String(note.summary).includes('unreported'))
    expect(relayed).toHaveLength(1)
    // The lead carried the first finding and dropped only the second.
    expect(relayed[0]!.summary).toBe('1 unreported finding')
    expect(relayed[0]!.text).toContain('display pipeline: Race at drivers/gpu/vblank.c:12')
    expect(relayed[0]!.text).not.toContain('netdev drivers:')
  })
})

describe('configuration is validated fail-loud', () => {
  it.each([
    [{ checkpointEveryCalls: -1 }, 'checkpointEveryCalls'],
    [{ checkpointEveryCalls: 1.5 }, 'checkpointEveryCalls'],
    [{ readBudgetTokens: -5 }, 'readBudgetTokens'],
    [{ bytesPerToken: 0 }, 'bytesPerToken'],
    [{ maxConsecutiveDenials: -1 }, 'maxConsecutiveDenials'],
    [{ synthesisMinChars: -1 }, 'synthesisMinChars'],
    [{ maxForcedContinuations: -1 }, 'maxForcedContinuations'],
    [{ scopeOverlap: 0 }, 'scopeOverlap'],
    [{ scopeOverlap: 1.5 }, 'scopeOverlap'],
    [{ contextFractionBudget: 2 }, 'contextFractionBudget'],
  ])('rejects %j', async (config) => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(AgentLoop, { agents: [] })
    await expect(ctx.plugin(AgentPacing, config as Config)).rejects.toThrow()
  })

  it('accepts the shipped defaults', async () => {
    const ctx = await harness()
    expect(ctx.get('tools')).toBeDefined()
  })
})
