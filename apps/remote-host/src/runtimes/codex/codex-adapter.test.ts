import { describe, expect, test } from 'bun:test'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { CodexRemoteRuntimeAdapter, type CodexRemoteRuntimeAdapterOptions } from './codex-adapter.js'
import type { CodexProcessBroker, CodexProcessBrokerEvents } from './codex-process-broker.js'

interface QueuedNotification {
  method: string
  params: unknown
}

class FakeCodexProcessBroker implements CodexProcessBroker {
  private events: CodexProcessBrokerEvents = { notification: () => undefined, exit: () => undefined }
  private queue: QueuedNotification[] = []
  disposed = false
  spawnCount = 0
  nextThreadId = 1
  nextTurnId = 1
  private probeVersion = '0.147.0'

  async spawn(): Promise<void> { this.spawnCount += 1 }

  onEvent(events: Partial<CodexProcessBrokerEvents>): void {
    if (events.notification) this.events.notification = events.notification
    if (events.exit) this.events.exit = events.exit
  }

  async probe(): Promise<{ version: string; experimentalApi: boolean }> {
    return { version: this.probeVersion, experimentalApi: false }
  }

  async createThread(): Promise<string> {
    return `thread_${this.nextThreadId++}`
  }

  async sendTurn(_threadId: string, text: string): Promise<string> {
    const turnId = `turn_${this.nextTurnId++}`
    // Simulate async streaming
    setImmediate(() => {
      this.events.notification('turns/started', { turnId })
      this.events.notification('items/text_start', { turnId })
      this.events.notification('items/text_delta', { turnId, itemId: 'item_1', delta: 'Hello' })
      this.events.notification('items/text_delta', { turnId, itemId: 'item_1', delta: ' world' })
      this.events.notification('items/text_end', { turnId, itemId: 'item_1', text: 'Hello world' })
      this.events.notification('items/assistant_completed', { turnId, text: 'Hello world' })
      this.events.notification('items/usage', { inputTokens: 10, outputTokens: 5 })
      this.events.notification('turns/completed', { turnId })
    })
    return turnId
  }

  async interrupt(_threadId: string, _turnId: string): Promise<void> {
    // Simulate interrupt by sending interrupted notification
    setImmediate(() => {
      this.events.notification('turns/interrupted', { turnId: _turnId })
    })
  }

  async respondUserInput(_requestId: string, _response: unknown): Promise<void> { /* no-op in fake */ }

  async readHistory(_threadId: string): Promise<unknown[]> {
    return [
      { type: 'turn', turnId: 'turn_1', text: 'hello' },
      { type: 'assistant_completed', turnId: 'turn_1', text: 'Hello world', thinking: '' },
      { type: 'tool_use_end', id: 'tool_1', name: 'read', state: 'completed', output: 'file contents' },
    ]
  }

  dispose(): void { this.disposed = true }
}

function createAdapter(opts?: CodexRemoteRuntimeAdapterOptions & { fake?: FakeCodexProcessBroker }): {
  adapter: CodexRemoteRuntimeAdapter
  fake: FakeCodexProcessBroker
} {
  const fake = opts?.fake ?? new FakeCodexProcessBroker()
  const adapter = new CodexRemoteRuntimeAdapter({
    ...opts,
    processBrokerFactory: () => fake,
  })
  return { adapter, fake }
}

describe('Codex remote runtime adapter', () => {
  test('probe returns available capability', async () => {
    const { adapter } = createAdapter()
    const cap = await adapter.probe()
    expect(cap.runtimeKind).toBe('codex')
    expect(cap.adapterMode).toBe('codex-app-server')
    expect(cap.version).toBe('0.147.0')
    expect(cap.available).toBe(true)
    expect(cap.features.questions).toBe(true)
    expect(cap.features.streaming).toBe(true)
    expect(cap.features.interrupt).toBe(true)
    expect(cap.features.approvals).toBe(false)
    expect(cap.digest).toHaveLength(64)
  })

  test('probe returns unavailable when process broker factory throws', async () => {
    const adapter = new CodexRemoteRuntimeAdapter({
      processBrokerFactory: () => ({
        spawn: async () => undefined,
        onEvent: () => undefined,
        probe: async () => { throw new Error('npx not found') },
        createThread: async () => '',
        sendTurn: async () => '',
        interrupt: async () => undefined,
        respondUserInput: async () => undefined,
        readHistory: async () => [],
        dispose: () => undefined,
      }),
    })
    const cap = await adapter.probe()
    expect(cap.available).toBe(false)
    expect(cap.unavailableReason).toBe('npx not found')
  })

  test('createSession returns a valid handle', async () => {
    const { adapter, fake } = createAdapter()
    const handle = await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    expect(handle.nativeSessionRef).toBe('thread_1')
    expect(handle.workerGeneration).toBe(1)
    expect(fake.spawnCount).toBe(1)
  })

  test('resumeSession increments workerGeneration', async () => {
    const { adapter } = createAdapter()
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const handle = await adapter.resumeSession({ hostSessionId: 'host_1', projectId: 'proj_1', nativeSessionRef: 'thread_1' })
    expect(handle.nativeSessionRef).toBe('thread_1')
    expect(handle.workerGeneration).toBe(2)
  })

  test('resumeSession throws for unknown hostSessionId', async () => {
    const { adapter } = createAdapter()
    await expect(adapter.resumeSession({ hostSessionId: 'unknown', projectId: 'proj_1', nativeSessionRef: 'x' }))
      .rejects.toThrow('Codex session binding not found')
  })

  test('submitTurn streams events and completes', async () => {
    const { adapter } = createAdapter()
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const events: RuntimeEvent[] = []
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      (event) => events.push(event),
    )
    expect(result.state).toBe('completed')
    // Should have streaming events
    const deltas = events.filter((e) => e.type === 'assistant.delta')
    expect(deltas.length).toBeGreaterThan(0)
    const completed = events.find((e) => e.type === 'assistant.completed')
    expect(completed).toBeDefined()
    if (completed && completed.type === 'assistant.completed') {
      expect(completed.payload.text).toBe('Hello world')
    }
  })

  test('submitTurn handles failure', async () => {
    const fake = new FakeCodexProcessBroker()
    fake.sendTurn = async () => {
      const turnId = `turn_X`
      setImmediate(() => {
        ;(fake as any).events?.notification?.('turns/failed', { turnId })
      })
      return turnId
    }
    const { adapter } = createAdapter({ fake })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      () => undefined,
    )
    expect(result.state).toBe('failed')
    expect(result.error?.code).toBe('codex_turn_failed')
  })

  test('submitTurn handles transport loss with force fencing', async () => {
    const fake = new FakeCodexProcessBroker()
    fake.sendTurn = async () => { throw new Error('transport lost') }
    const { adapter } = createAdapter({ fake })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      () => undefined,
    )
    expect(result).toMatchObject({ state: 'unknown', runtimeFenced: true })
    expect(fake.disposed).toBe(true)
  })

  test('interrupt calls process broker interrupt', async () => {
    const fake = new FakeCodexProcessBroker()
    let interrupted = false
    fake.interrupt = async (_threadId, _turnId) => { interrupted = true }
    const { adapter } = createAdapter({ fake })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    await adapter.interrupt({ hostSessionId: 'host_1', turnId: 'turn_1' })
    expect(interrupted).toBe(true)
  })

  test('readSnapshot returns items from history', async () => {
    const { adapter } = createAdapter()
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const snapshot = await adapter.readSnapshot({ hostSessionId: 'host_1' })
    expect(snapshot.items.length).toBeGreaterThan(0)
    const userItem = snapshot.items.find((i) => i.kind === 'user')
    expect(userItem).toBeDefined()
    const assistantItem = snapshot.items.find((i) => i.kind === 'assistant')
    expect(assistantItem).toBeDefined()
    const toolItem = snapshot.items.find((i) => i.kind === 'tool')
    expect(toolItem).toBeDefined()
  })

  test('disposeSession disposes the process broker', async () => {
    const { adapter, fake } = createAdapter()
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    await adapter.disposeSession('host_1')
    expect(fake.disposed).toBe(true)
  })

  test('disposeSession is idempotent for unknown sessions', async () => {
    const { adapter } = createAdapter()
    await expect(adapter.disposeSession('host_unknown')).resolves.toBeUndefined()
  })

  test('forceDisposeSession disposes the process broker', async () => {
    const { adapter, fake } = createAdapter()
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    await adapter.forceDisposeSession('host_1')
    expect(fake.disposed).toBe(true)
  })

  test('submitTurn throws for unknown hostSessionId', async () => {
    const { adapter } = createAdapter()
    await expect(adapter.submitTurn(
      { hostSessionId: 'unknown', turnId: 'turn_1', text: 'hello', attachments: [] },
      () => undefined,
    )).rejects.toThrow('Codex runtime binding is unavailable')
  })

  test('readSnapshot works for unknown hostSessionId', async () => {
    const { adapter } = createAdapter()
    await expect(adapter.readSnapshot({ hostSessionId: 'unknown' })).rejects.toThrow('Codex runtime binding is unavailable')
  })

  test('event mapper processes tool events', async () => {
    const fake = new FakeCodexProcessBroker()
    fake.sendTurn = async () => {
      const turnId = 'turn_T'
      setImmediate(() => {
        const notify = (fake as any).events?.notification
        if (!notify) return
        notify('turns/started', { turnId })
        notify('items/tool_use_start', { turnId, itemId: 'tool_1', name: 'read', input: { file: 'test.txt' } })
        notify('items/tool_use_end', { turnId, itemId: 'tool_1', name: 'read', state: 'completed', output: 'content' })
        notify('turns/completed', { turnId })
      })
      return turnId
    }
    const { adapter } = createAdapter({ fake })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const events: RuntimeEvent[] = []
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'read file', attachments: [] },
      (event) => events.push(event),
    )
    expect(result.state).toBe('completed')
    const toolStarted = events.find((e) => e.type === 'tool.started')
    expect(toolStarted).toBeDefined()
    const toolCompleted = events.find((e) => e.type === 'tool.completed')
    expect(toolCompleted).toBeDefined()
  })

  test('event mapper processes thinking events', async () => {
    const fake = new FakeCodexProcessBroker()
    fake.sendTurn = async () => {
      const turnId = 'turn_TH'
      setImmediate(() => {
        const notify = (fake as any).events?.notification
        if (!notify) return
        notify('turns/started', { turnId })
        notify('items/thinking_start', { turnId })
        notify('items/thinking_delta', { turnId, delta: 'Hmm...' })
        notify('items/thinking_end', { turnId, text: 'Hmm...' })
        notify('items/text_start', { turnId })
        notify('items/text_end', { turnId, text: 'ok' })
        notify('items/assistant_completed', { turnId, text: 'ok', thinking: 'Hmm...' })
        notify('turns/completed', { turnId })
      })
      return turnId
    }
    const { adapter } = createAdapter({ fake })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const events: RuntimeEvent[] = []
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] },
      (event) => events.push(event),
    )
    expect(result.state).toBe('completed')
    const thinkingDeltas = events.filter((e) => e.type === 'thinking.delta')
    expect(thinkingDeltas.length).toBeGreaterThan(0)
  })

  test('requestUserInput triggers approval broker', async () => {
    const fake = new FakeCodexProcessBroker()
    fake.sendTurn = async () => {
      const turnId = 'turn_UI'
      setImmediate(() => {
        const notify = (fake as any).events?.notification
        if (!notify) return
        notify('notifications/requestUserInput', {
          turnId,
          requestId: 'req_1',
          prompt: 'Allow tool?',
          options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }],
        })
        // Need to complete the turn somehow since approval defaults to deny on timeout
        notify('turns/completed', { turnId })
      })
      return turnId
    }
    // Enable permission broker
    const { adapter } = createAdapter({ fake, permissionBrokerEnabled: true, approvalTimeoutMs: 5000 })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'proj_1' })
    const events: RuntimeEvent[] = []
    const result = await adapter.submitTurn(
      { hostSessionId: 'host_1', turnId: 'turn_1', text: 'do something', attachments: [] },
      (event) => events.push(event),
    )
    expect(result.state).toBe('completed')
    const interactionEvents = events.filter((e) => e.type === 'interaction.requested')
    expect(interactionEvents.length).toBeGreaterThan(0)
    if (interactionEvents.length > 0) {
      const req = interactionEvents[0]
      if (req.type === 'interaction.requested') {
        expect(req.payload.kind).toBe('question')
        expect(req.payload.prompt).toBe('Allow tool?')
      }
    }
  })
})
