import { describe, expect, test } from 'bun:test'
import type { ExecutorClient, ExecutorRequestOptions } from '../../executors/executor-client.js'
import type { ExecutorEvent, ExecutorMethod } from '../../executors/executor-contract.js'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { PiRemoteRuntimeAdapter } from './pi-adapter.js'
import { PiModelProxyBroker } from './pi-model-proxy.js'

function capability() {
  return {
    runtimeKind: 'pi', adapterMode: 'pi-sdk', version: '0.82.1', digest: 'a'.repeat(64), available: true,
    features: { history: true, streaming: true, approvals: false, questions: false, interrupt: true, imageInput: false, fileInput: true },
  }
}

class FakeExecutor implements ExecutorClient {
  runtimeKind = 'pi' as const
  workerGeneration = 1
  calls: Array<{ method: ExecutorMethod; payload: Record<string, unknown> }> = []
  failTurn = false
  forceCalls = 0

  async request(method: ExecutorMethod, payload: Record<string, unknown>, rawOptions?: number | ExecutorRequestOptions): Promise<Record<string, unknown>> {
    this.calls.push({ method, payload })
    if (method === 'runtime.probe') return { capability: capability() }
    if (method === 'session.create' || method === 'session.resume') return { nativeSessionRef: method === 'session.resume' ? payload.nativeSessionRef : '/runtime/pi/native.jsonl', workerGeneration: 9 }
    if (method === 'turn.submit') {
      if (this.failTurn) throw new Error('transport lost')
      const options = typeof rawOptions === 'object' ? rawOptions : undefined
      options?.onEvent?.({
        type: 'executor.event', requestId: 'r1', sequence: 1,
        hostSessionId: String(payload.hostSessionId), turnId: String(payload.turnId), workerGeneration: 9,
        event: { type: 'tool.completed', payload: { itemId: 'tool_1', name: 'read', state: 'completed', output: '/opt/ai/projects/demo/README.md' } },
      } satisfies ExecutorEvent)
      return { state: 'completed' }
    }
    if (method === 'session.forceDispose') { this.forceCalls += 1; return {} }
    if (method === 'session.snapshot') return { items: [] }
    return {}
  }
  close(): void {}
}

function broker(): PiModelProxyBroker {
  return new PiModelProxyBroker({
    providerId: 'test', modelId: 'model', api: 'openai-completions', upstreamBaseUrl: 'https://models.example/v1', auth: 'bearer', credential: async () => 'secret',
    model: { name: 'Model', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100 },
  })
}

describe('Pi remote runtime adapter', () => {
  test('keeps project/native paths private and maps a scoped streaming turn', async () => {
    const executor = new FakeExecutor()
    const adapter = new PiRemoteRuntimeAdapter({
      executor, registry: { internalPath: () => '/opt/ai/projects/demo' }, files: { readText: async () => ({ path: 'AGENTS.md', text: 'instructions', sha256: 'a'.repeat(64), size: 12 }) },
      modelBroker: broker(), modelProxy: { baseUrl: 'http://127.0.0.1:1234', close: async () => undefined }, permissionBrokerEnabled: false,
    })
    const handle = await adapter.createSession({ hostSessionId: 'host_1', projectId: 'opaque_project' })
    expect(handle).toEqual({ nativeSessionRef: '/runtime/pi/native.jsonl', workerGeneration: 9 })
    const create = executor.calls.find((call) => call.method === 'session.create')!
    expect(create.payload.projectCwd).toBe('/opt/ai/projects/demo')
    expect(JSON.stringify(create.payload.modelProfile)).not.toContain('secret')
    const events: RuntimeEvent[] = []
    expect((await adapter.submitTurn({ hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] }, (event) => events.push(event))).state).toBe('completed')
    expect(JSON.stringify(events)).not.toContain('/opt/ai/projects/demo')
    expect(JSON.stringify(events)).toContain('./README.md')
  })

  test('reports an unknown outcome only after transport loss is force fenced', async () => {
    const executor = new FakeExecutor()
    const adapter = new PiRemoteRuntimeAdapter({
      executor, registry: { internalPath: () => '/opt/ai/projects/demo' }, files: { readText: async () => { const error = new Error('missing') as Error & { code: string }; error.code = 'not_found'; throw error } },
      modelBroker: broker(), modelProxy: { baseUrl: 'http://127.0.0.1:1234', close: async () => undefined }, permissionBrokerEnabled: false,
    })
    await adapter.createSession({ hostSessionId: 'host_1', projectId: 'opaque_project' })
    executor.failTurn = true
    const result = await adapter.submitTurn({ hostSessionId: 'host_1', turnId: 'turn_1', text: 'hello', attachments: [] }, () => undefined)
    expect(result).toMatchObject({ state: 'unknown', runtimeFenced: true })
    expect(executor.forceCalls).toBe(1)
  })

  test('uses force fencing when a session generation is unknown', async () => {
    const executor = new FakeExecutor()
    const adapter = new PiRemoteRuntimeAdapter({ executor, registry: { internalPath: () => '/p' }, files: { readText: async () => { throw new Error('unused') } }, permissionBrokerEnabled: false })
    await adapter.disposeSession('host_unknown')
    expect(executor.forceCalls).toBe(1)
  })

  test('fails capability closed when the credential-injecting model proxy is absent', async () => {
    const adapter = new PiRemoteRuntimeAdapter({ executor: new FakeExecutor(), registry: { internalPath: () => '/p' }, files: { readText: async () => { throw new Error('unused') } }, permissionBrokerEnabled: false })
    expect(await adapter.probe()).toMatchObject({ available: false, unavailableReason: 'Pi model proxy is not configured' })
  })
})
