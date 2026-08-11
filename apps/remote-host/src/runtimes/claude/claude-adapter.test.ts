import { describe, expect, test } from 'bun:test'
import type { ExecutorClient, ExecutorRequestOptions } from '../../executors/executor-client.js'
import type { ExecutorEvent, ExecutorMethod } from '../../executors/executor-contract.js'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { ClaudeRemoteRuntimeAdapter } from './claude-adapter.js'

function capability() {
  return {
    runtimeKind: 'claude-code',
    adapterMode: 'claude-agent-sdk',
    version: '0.3.226',
    digest: 'a'.repeat(64),
    available: true,
    features: {
      history: true,
      streaming: true,
      approvals: true,
      questions: true,
      interrupt: true,
      imageInput: true,
      fileInput: true,
    },
  }
}

class FakeExecutor implements ExecutorClient {
  runtimeKind = 'claude-code' as const
  workerGeneration = 1
  calls: Array<{ method: ExecutorMethod; payload: Record<string, unknown> }> = []
  failTurn = false
  forceCalls = 0

  async request(
    method: ExecutorMethod,
    payload: Record<string, unknown>,
    rawOptions?: number | ExecutorRequestOptions,
  ): Promise<Record<string, unknown>> {
    this.calls.push({ method, payload })
    if (method === 'runtime.probe') return { capability: capability() }
    if (method === 'session.create' || method === 'session.resume') {
      return {
        nativeSessionRef:
          method === 'session.resume'
            ? payload.nativeSessionRef
            : `claude_${payload.hostSessionId}_abc123`,
        workerGeneration: 9,
      }
    }
    if (method === 'turn.submit') {
      if (this.failTurn) throw new Error('transport lost')
      const options = typeof rawOptions === 'object' ? rawOptions : undefined
      options?.onEvent?.({
        type: 'executor.event',
        requestId: 'r1',
        sequence: 1,
        hostSessionId: String(payload.hostSessionId),
        turnId: String(payload.turnId),
        workerGeneration: 9,
        event: {
          type: 'tool.completed',
          payload: {
            itemId: 'tool_1',
            name: 'Read',
            state: 'completed',
            output: '/opt/ai/projects/demo/README.md',
          },
        },
      } satisfies ExecutorEvent)
      return { state: 'completed' }
    }
    if (method === 'session.forceDispose') {
      this.forceCalls += 1
      return {}
    }
    if (method === 'session.snapshot') return { items: [] }
    return {}
  }

  close(): void {}
}

describe('Claude remote runtime adapter', () => {
  test('keeps project paths private and maps a streaming turn', async () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/opt/ai/projects/demo' },
      permissionBrokerEnabled: false,
    })

    const handle = await adapter.createSession({
      hostSessionId: 'host_1',
      projectId: 'opaque_project',
    })
    expect(handle.nativeSessionRef).toMatch(/^claude_host_1_/)
    expect(handle.workerGeneration).toBe(9)

    const create = executor.calls.find((call) => call.method === 'session.create')!
    expect(create.payload.projectCwd).toBe('/opt/ai/projects/demo')

    const events: RuntimeEvent[] = []
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      (event) => events.push(event),
    )
    expect(result.state).toBe('completed')
    expect(JSON.stringify(events)).not.toContain('/opt/ai/projects/demo')
    expect(JSON.stringify(events)).toContain('./README.md')
  })

  test('reports unknown outcome after transport loss is force fenced', async () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/opt/ai/projects/demo' },
      permissionBrokerEnabled: false,
    })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'opaque_project' })
    executor.failTurn = true
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      () => undefined,
    )
    expect(result).toMatchObject({ state: 'unknown', runtimeFenced: true })
    expect(executor.forceCalls).toBe(1)
  })

  test('uses force fencing when session generation is unknown', async () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/p' },
      permissionBrokerEnabled: false,
    })
    await adapter.disposeSession('host_unknown')
    expect(executor.forceCalls).toBe(1)
  })

  test('probe returns capability via executor', async () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/p' },
      permissionBrokerEnabled: false,
    })
    const cap = await adapter.probe()
    expect(cap.runtimeKind).toBe('claude-code')
    expect(cap.adapterMode).toBe('claude-agent-sdk')
    expect(cap.version).toBe('0.3.226')
  })

  test('probe falls back to local capability when executor is unavailable', async () => {
    class BrokenExecutor implements ExecutorClient {
      runtimeKind = 'claude-code' as const
      workerGeneration = 0
      async request(): Promise<Record<string, unknown>> {
        throw new Error('unavailable')
      }
      close(): void {}
    }
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor: new BrokenExecutor(),
      registry: { internalPath: () => '/p' },
      permissionBrokerEnabled: true,
    })
    const cap = await adapter.probe()
    expect(cap.runtimeKind).toBe('claude-code')
    expect(cap.adapterMode).toBe('claude-agent-sdk')
    expect(cap.available).toBe(true)
    expect(cap.features.approvals).toBe(true)
  })

  test('adapter kind and mode are correct', () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/p' },
      permissionBrokerEnabled: false,
    })
    expect(adapter.kind).toBe('claude-code')
    expect(adapter.adapterMode).toBe('claude-agent-sdk')
  })

  test('resumeSession reuses existing native session ref', async () => {
    const executor = new FakeExecutor()
    const adapter = new ClaudeRemoteRuntimeAdapter({
      executor,
      registry: { internalPath: () => '/p' },
      permissionBrokerEnabled: false,
    })
    const handle = await adapter.resumeSession({
      hostSessionId: 'host_1',
      projectId: 'p',
      nativeSessionRef: 'claude_host_1_abc123',
    })
    expect(handle.nativeSessionRef).toBe('claude_host_1_abc123')
    expect(handle.workerGeneration).toBe(9)
  })
})

// ---------------------------------------------------------------------------
// Worker runtime tests
// ---------------------------------------------------------------------------
import { ClaudeWorkerRuntime, type ClaudeSDKQuery } from './claude-worker.js'

function sdkQuery(
  messages: Record<string, unknown>[],
): ClaudeSDKQuery {
  return async function* () {
    for (const msg of messages) yield msg
  }
}

describe('Claude worker runtime', () => {
  test('completes a turn with assistant + tool messages', async () => {
    const worker = new ClaudeWorkerRuntime({
      hostSessionId: 'host_1',
      workerGeneration: 4,
      projectCwd: '/opt/ai/projects/demo',
      permissionBrokerEnabled: false,
      query: sdkQuery([
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Hello from Claude' },
              { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'README.md' } },
            ],
          },
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'file content here' }] },
            ],
          },
        },
        { type: 'result', subtype: 'success', usage: { input_tokens: 100, output_tokens: 50 } },
      ]),
      emit: () => undefined,
    })
    const created = await worker.create()
    const result = await worker.submitTurn('turn_1', 'hello', [])
    expect(result.state).toBe('completed')
    expect(created.nativeSessionRef).toMatch(/^claude_host_1_/)
  })

  test('interrupts a turn', async () => {
    let aborted = false
    const worker = new ClaudeWorkerRuntime({
      hostSessionId: 'host_1',
      workerGeneration: 4,
      projectCwd: '/opt/ai/projects/demo',
      permissionBrokerEnabled: false,
      query: async function* () {
        try {
          yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'thinking...' }] } }
          await new Promise<void>((resolve) => setTimeout(resolve, 10_000))
        } finally {
          aborted = true
        }
      },
      emit: () => undefined,
    })
    await worker.create()
    const turn = worker.submitTurn('turn_1', 'hello', [])
    await new Promise((resolve) => setTimeout(resolve, 20))
    await worker.interrupt('turn_1')
    const result = await turn
    expect(result.state).toBe('interrupted')
  })

  test('dispose cleans up resources', async () => {
    let disposed = false
    const worker = new ClaudeWorkerRuntime({
      hostSessionId: 'host_1',
      workerGeneration: 4,
      projectCwd: '/p',
      permissionBrokerEnabled: false,
      query: sdkQuery([
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
        { type: 'result', subtype: 'success' },
      ]),
      emit: () => undefined,
    })
    await worker.create()
    const result = await worker.submitTurn('turn_1', 'hello', [])
    expect(result.state).toBe('completed')
    await worker.dispose()
  })

  test('snapshot returns stable items', async () => {
    const worker = new ClaudeWorkerRuntime({
      hostSessionId: 'host_1',
      workerGeneration: 4,
      projectCwd: '/p',
      permissionBrokerEnabled: false,
      query: sdkQuery([
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'I need to read a file' },
              { type: 'text', text: 'Let me check' },
            ],
          },
        },
        { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } },
      ]),
      emit: () => undefined,
    })
    await worker.create()
    await worker.submitTurn('turn_1', 'hello', [])
    const snapshot = await worker.snapshot()
    expect(snapshot.length).toBeGreaterThanOrEqual(2)
    expect(snapshot.some((item) => item.kind === 'thinking')).toBe(true)
    expect(snapshot.some((item) => item.kind === 'assistant')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Event mapper tests
// ---------------------------------------------------------------------------
import { ClaudeEventMapper } from './claude-event-mapper.js'
import type { RemoteSnapshotItem } from '@proma/remote-host-protocol'

describe('Claude event mapper', () => {
  test('maps assistant message with text, thinking, and tool_use', async () => {
    const events: RuntimeEvent[] = []
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: (event) => events.push(event),
      bind: async () => undefined,
    })

    mapper.handle({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should read the file' },
          { type: 'text', text: 'Let me read the file for you.' },
          { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: 'config.json' } },
        ],
      },
    })

    const thinkingEvents = events.filter((e) => e.type === 'thinking.completed')
    const assistantEvents = events.filter((e) => e.type === 'assistant.completed')
    const toolEvents = events.filter((e) => e.type === 'tool.started')

    expect(thinkingEvents).toHaveLength(1)
    expect(assistantEvents).toHaveLength(1)
    expect(toolEvents).toHaveLength(1)

    const toolEvent = toolEvents[0]!
    expect(toolEvent.type).toBe('tool.started')
    if (toolEvent.type === 'tool.started') {
      expect(toolEvent.payload.name).toBe('Read')
    }

    expect(mapper.snapshot().length).toBeGreaterThanOrEqual(2)
  })

  test('maps user message with tool_result to tool.completed', async () => {
    const events: RuntimeEvent[] = []
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: (event) => events.push(event),
      bind: async () => undefined,
    })

    // First, register the tool_use
    mapper.handle({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: 'test.txt' } }],
      },
    })

    // Then the tool result
    mapper.handle({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'text', text: 'file contents' }] },
        ],
      },
    })

    const completedEvents = events.filter((e) => e.type === 'tool.completed')
    expect(completedEvents).toHaveLength(1)
    const completed = completedEvents[0]!
    if (completed.type === 'tool.completed') {
      expect(completed.payload.state).toBe('completed')
    }

    expect(mapper.snapshot().some((item) => item.kind === 'tool' && item.name === 'Read')).toBe(true)
  })

  test('marks result as interrupted on max_turns', async () => {
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: () => undefined,
      bind: async () => undefined,
    })

    mapper.handle({ type: 'result', subtype: 'max_turns' })
    expect(mapper.wasInterrupted()).toBe(true)
    expect(mapper.failed()).toBe(false)
  })

  test('marks result as failed on error', async () => {
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: () => undefined,
      bind: async () => undefined,
    })

    mapper.handle({ type: 'result', subtype: 'error_during_execution' })
    expect(mapper.failed()).toBe(true)
  })

  test('emits usage from result message', async () => {
    const events: RuntimeEvent[] = []
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: (event) => events.push(event),
      bind: async () => undefined,
    })

    mapper.handle({
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 150, output_tokens: 75 },
    })

    const usageEvents = events.filter((e) => e.type === 'usage.updated')
    expect(usageEvents).toHaveLength(1)
    if (usageEvents[0]?.type === 'usage.updated') {
      expect(usageEvents[0].payload.inputTokens).toBe(150)
      expect(usageEvents[0].payload.outputTokens).toBe(75)
    }
  })

  test('handles unknown event types gracefully', () => {
    const events: RuntimeEvent[] = []
    const mapper = new ClaudeEventMapper({
      hostSessionId: 'host_1',
      turnId: 'turn_1',
      emit: (event) => events.push(event),
      bind: async () => undefined,
    })

    mapper.handle({ type: 'unknown_event_type', data: {} })
    expect(events).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// Permission broker tests
// ---------------------------------------------------------------------------
import { ClaudePermissionBroker } from './claude-permission-broker.js'
import type { RemoteInteractionResponse } from '@proma/remote-host-protocol'

function interactionResponse(
  interactionId: string,
  workerGeneration: number,
  status: RemoteInteractionResponse['status'],
): RemoteInteractionResponse {
  return {
    interactionId,
    workerGeneration,
    status,
    respondedAt: new Date().toISOString(),
    ...(status === 'allowed' ? { optionId: 'allow_once' } : {}),
  }
}

describe('Claude permission broker', () => {
  test('allows read-only tools, blocks side effects until allow-once response', async () => {
    const events: RuntimeEvent[] = []
    const broker = new ClaudePermissionBroker({
      hostSessionId: 'host_1',
      workerGeneration: 7,
      enabled: true,
      timeoutMs: 1_000,
      projectCwd: '/opt/ai/projects/demo',
      emit: (_turnId, event) => events.push(event),
    })
    broker.setTurn('turn_1')

    // Read-only tool should be allowed immediately
    const readResult = await broker.authorize('Read', { file_path: 'README.md' })
    expect(readResult.behavior).toBe('allow')

    // Side-effect tool requires approval
    const writePromise = broker.authorize('Write', { file_path: 'out.txt', content: 'data' })
    const interaction = events.find((e) => e.type === 'interaction.requested')
    expect(interaction?.type).toBe('interaction.requested')
    if (!interaction || interaction.type !== 'interaction.requested') throw new Error('missing interaction')
    expect(interaction.payload.prompt).not.toContain('/opt/ai/projects/demo')

    // Wrong worker generation should be rejected
    expect(broker.respond(interaction.payload.runtimeRequestId, 'turn_1', 6, interactionResponse('pub_1', 6, 'allowed'))).toBe(false)

    // Correct response should approve
    expect(broker.respond(interaction.payload.runtimeRequestId, 'turn_1', 7, interactionResponse('pub_1', 7, 'allowed'))).toBe(true)
    expect(await writePromise).toEqual({ behavior: 'allow' })
  })

  test('denies side effects when disabled', async () => {
    const broker = new ClaudePermissionBroker({
      hostSessionId: 'host_1',
      workerGeneration: 1,
      enabled: false,
      timeoutMs: 10,
      projectCwd: '/p',
      emit: () => {
        throw new Error('must not emit')
      },
    })
    broker.setTurn('turn_1')
    const result = await broker.authorize('Write', {})
    expect(result.behavior).toBe('deny')
  })

  test('denies on timeout', async () => {
    const events: RuntimeEvent[] = []
    const broker = new ClaudePermissionBroker({
      hostSessionId: 'host_1',
      workerGeneration: 2,
      enabled: true,
      timeoutMs: 5,
      projectCwd: '/p',
      emit: (_turnId, event) => events.push(event),
    })
    broker.setTurn('turn_2')
    const result = await broker.authorize('Edit', {})
    expect(result.behavior).toBe('deny')
  })

  test('denyTurn rejects pending authorizations', async () => {
    const events: RuntimeEvent[] = []
    const broker = new ClaudePermissionBroker({
      hostSessionId: 'host_1',
      workerGeneration: 3,
      enabled: true,
      timeoutMs: 500,
      projectCwd: '/p',
      emit: (_turnId, event) => events.push(event),
    })
    broker.setTurn('turn_3')
    const pending = broker.authorize('Write', { path: 'out.txt' })
    broker.denyTurn('turn_3')
    const result = await pending
    expect(result.behavior).toBe('deny')
  })

  test('close rejects all pending', async () => {
    const events: RuntimeEvent[] = []
    const broker = new ClaudePermissionBroker({
      hostSessionId: 'host_1',
      workerGeneration: 4,
      enabled: true,
      timeoutMs: 500,
      projectCwd: '/p',
      emit: (_turnId, event) => events.push(event),
    })
    broker.setTurn('turn_4')
    const pending = broker.authorize('Write', {})
    broker.close()
    const result = await pending
    expect(result.behavior).toBe('deny')
  })
})

// ---------------------------------------------------------------------------
// Capability tests
// ---------------------------------------------------------------------------
import { probeClaudeCapability, CLAUDE_SDK_VERSION } from './claude-capability.js'

describe('Claude capability', () => {
  test('returns base capability with correct signature', () => {
    const cap = probeClaudeCapability({ permissionBrokerEnabled: true })
    expect(cap.runtimeKind).toBe('claude-code')
    expect(cap.adapterMode).toBe('claude-agent-sdk')
    expect(cap.version).toBe(CLAUDE_SDK_VERSION)
    expect(cap.available).toBe(true)
    expect(cap.features.approvals).toBe(true)
    expect(cap.features.history).toBe(true)
    expect(cap.features.streaming).toBe(true)
    expect(cap.features.questions).toBe(false)
    expect(cap.features.interrupt).toBe(true)
    expect(cap.features.imageInput).toBe(true)
    expect(cap.features.fileInput).toBe(true)
    expect(cap.digest).toMatch(/^[a-f0-9]{64}$/)
  })

  test('returns unavailable when SDK is marked unavailable', () => {
    const cap = probeClaudeCapability({ permissionBrokerEnabled: false, sdkAvailable: false })
    expect(cap.available).toBe(false)
    expect(cap.unavailableReason).toContain('not available')
  })

  test('disables approvals when permission broker is off', () => {
    const cap = probeClaudeCapability({ permissionBrokerEnabled: false })
    expect(cap.features.approvals).toBe(false)
  })
})
