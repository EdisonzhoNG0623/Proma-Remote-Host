import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { RemoteInteractionResponse, RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { PiEventMapper } from './pi-event-mapper.js'
import { PiPermissionBroker } from './pi-permission-broker.js'
import { PiSessionFiles, type PiSessionManagerLike } from './pi-session-files.js'
import { PiWorkerRuntime, type PiAgentSessionLike } from './pi-worker-runtime.js'

function response(interactionId: string, workerGeneration: number, status: RemoteInteractionResponse['status']): RemoteInteractionResponse {
  return { interactionId, workerGeneration, status, respondedAt: new Date().toISOString(), ...(status === 'allowed' ? { optionId: 'allow_once' } : {}) }
}

describe('Pi permission broker', () => {
  test('allows read-only tools but blocks side effects until an exact allow-once response', async () => {
    const events: RuntimeEvent[] = []
    const broker = new PiPermissionBroker({ hostSessionId: 'host_1', workerGeneration: 7, enabled: true, timeoutMs: 1_000, projectCwd: '/opt/ai/projects/demo', emit: (_turnId, event) => events.push(event) })
    broker.setTurn('turn_1')
    expect(await broker.authorize('call_read', 'read', { path: 'README.md' })).toBe(true)
    const pending = broker.authorize('call_bash', 'bash', { command: 'touch /opt/ai/projects/demo/x' })
    const interaction = events.find((event) => event.type === 'interaction.requested')
    expect(interaction?.type).toBe('interaction.requested')
    if (!interaction || interaction.type !== 'interaction.requested') throw new Error('missing interaction')
    expect(interaction.payload.prompt).not.toContain('/opt/ai/projects/demo')
    expect(broker.respond(interaction.payload.runtimeRequestId, 'turn_1', 6, response('public_1', 6, 'allowed'))).toBe(false)
    expect(broker.respond(interaction.payload.runtimeRequestId, 'turn_1', 7, response('public_1', 7, 'allowed'))).toBe(true)
    expect(await pending).toBe(true)
    expect(await broker.authorize('call_bash', 'bash', { command: 'same id' })).toBe(false)
  })

  test('denies side effects when disabled, timed out, interrupted, disconnected, or answered late', async () => {
    const disabled = new PiPermissionBroker({ hostSessionId: 'host_1', workerGeneration: 1, enabled: false, timeoutMs: 10, projectCwd: '/p', emit: () => { throw new Error('must not emit') } })
    disabled.setTurn('turn_1')
    expect(await disabled.authorize('call_1', 'write', {})).toBe(false)

    const events: RuntimeEvent[] = []
    const timed = new PiPermissionBroker({ hostSessionId: 'host_1', workerGeneration: 2, enabled: true, timeoutMs: 5, projectCwd: '/p', emit: (_turnId, event) => events.push(event) })
    timed.setTurn('turn_2')
    expect(await timed.authorize('call_2', 'edit', {})).toBe(false)
    const interaction = events[0]
    if (!interaction || interaction.type !== 'interaction.requested') throw new Error('missing interaction')
    expect(timed.respond(interaction.payload.runtimeRequestId, 'turn_2', 2, response('public_2', 2, 'allowed'))).toBe(false)

    timed.setTurn('turn_3')
    const interrupted = timed.authorize('call_3', 'bash', {})
    timed.denyTurn('turn_3')
    expect(await interrupted).toBe(false)
    timed.close()
  })
})

describe('Pi event ordering mapper', () => {
  test('streams stable IDs, binds only after matching native entries, and snapshots terminal items', async () => {
    const events: RuntimeEvent[] = []
    const bindings: Array<{ entry: string; items: RemoteSnapshotItem[] }> = []
    const mapper = new PiEventMapper({ hostSessionId: 'host_1', turnId: 'turn_1', emit: (event) => events.push(event), bind: async (entry, items) => { bindings.push({ entry, items }) } })
    const finalMessage = {
      role: 'assistant', content: [{ type: 'thinking', thinking: 'think' }, { type: 'text', text: 'hello' }], stopReason: 'stop',
      usage: { input: 3, cacheRead: 1, cacheWrite: 0, output: 2, cost: { total: 0.01 } },
    }
    mapper.handle({ type: 'message_start', message: { role: 'assistant' } })
    mapper.handle({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'th' } })
    mapper.handle({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'he' } })
    mapper.handle({ type: 'message_end', message: finalMessage })
    expect(bindings).toHaveLength(0)
    mapper.bindPersistedEntries([{ id: 'user_entry', type: 'message', message: { role: 'user' } }])
    expect(bindings).toHaveLength(0)
    mapper.bindPersistedEntries([{ id: 'assistant_entry', type: 'message', message: finalMessage }])
    await mapper.flushBindings()
    expect(bindings.map((item) => item.entry)).toEqual(['assistant_entry'])
    expect(mapper.snapshot().map((item) => item.kind)).toEqual(['thinking', 'assistant'])
    const assistantEvents = events.filter((event) => event.type.startsWith('assistant.'))
    expect(assistantEvents).toHaveLength(2)
    expect((assistantEvents[0] as { payload: { itemId: string } }).payload.itemId).toBe((assistantEvents[1] as { payload: { itemId: string } }).payload.itemId)
  })

  test('correlates parallel tool completion by toolCallId rather than completion order', async () => {
    const events: RuntimeEvent[] = []
    const bindings: Array<{ entry: string; items: RemoteSnapshotItem[] }> = []
    const mapper = new PiEventMapper({ hostSessionId: 'host_1', turnId: 'turn_2', emit: (event) => events.push(event), bind: async (entry, items) => { bindings.push({ entry, items }) } })
    mapper.handle({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'read', args: { path: 'a' } })
    mapper.handle({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'read', args: { path: 'b' } })
    mapper.handle({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'read', result: { content: [{ type: 'text', text: 'B' }] }, isError: false })
    mapper.handle({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'read', result: { content: [{ type: 'text', text: 'A' }] }, isError: false })
    mapper.bindPersistedEntries([
      { id: 'result_a', type: 'message', message: { role: 'toolResult', toolCallId: 'a' } },
      { id: 'result_b', type: 'message', message: { role: 'toolResult', toolCallId: 'b' } },
    ])
    await mapper.flushBindings()
    expect(bindings.map((binding) => [binding.entry, binding.items[0]?.kind === 'tool' ? binding.items[0].output : undefined])).toEqual([['result_a', ['A']], ['result_b', ['B']]])
    expect(events.filter((event) => event.type === 'tool.completed')).toHaveLength(2)
  })
})

describe('Pi worker runtime', () => {
  test('uses the exact project cwd, does not put attachment paths in prompts, and stops in the required order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'proma-pi-worker-'))
    try {
      const project = resolve(root, 'project')
      await mkdir(project)
      const attachmentPath = join(root, 'private-attachment.txt')
      const attachmentBytes = Buffer.from('attachment text', 'utf8')
      await writeFile(attachmentPath, attachmentBytes)
      const order: string[] = []
      let sent: unknown
      let activeManager: Manager | undefined
      let listener: ((event: unknown) => void) | undefined
      let releaseTurn: (() => void) | undefined
      const session: PiAgentSessionLike = {
        subscribe: (next) => { listener = next; return () => { listener = undefined } },
        sendUserMessage: async (content) => {
          sent = content
          listener?.({ type: 'message_start', message: { role: 'assistant' } })
          await new Promise<void>((resolvePromise) => { releaseTurn = resolvePromise })
          const message = { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'aborted', usage: { input: 1, output: 1 } }
          listener?.({ type: 'message_end', message })
          activeManager?.entries.push({ id: 'assistant_native', type: 'message', message })
        },
        abortCompaction: () => { order.push('compaction') },
        abortBranchSummary: () => { order.push('branch') },
        abortRetry: () => { order.push('retry') },
        abortBash: () => { order.push('bash') },
        abort: async () => { order.push('abort'); releaseTurn?.() },
        dispose: () => { order.push('dispose') },
      }
      class Manager implements PiSessionManagerLike {
        private file: string
        readonly entries: unknown[] = []
        constructor(private readonly cwd: string, file: string) { this.file = file }
        getSessionFile(): string { return this.file }
        getSessionId(): string { return 'native_1' }
        getCwd(): string { return this.cwd }
        setSessionFile(path: string): void { this.file = path; writeFileSync(path, '{"type":"session"}\n') }
        getEntries(): unknown[] { return [...this.entries] }
      }
      const sessionFiles = new PiSessionFiles(root, {
        create: (cwd, directory) => activeManager = new Manager(cwd, join(directory!, 'native.jsonl')),
        open: (path, _directory, cwd) => activeManager = new Manager(cwd!, path),
      })
      const worker = new PiWorkerRuntime({
        hostSessionId: 'host_1', workerGeneration: 4, projectCwd: project, sessionFiles,
        modelProfile: { providerId: 'test', modelId: 'model', api: 'openai-completions', proxyBaseUrl: 'http://127.0.0.1:1', proxyToken: 'scoped', model: { name: 'Test', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100 } },
        permissionBrokerEnabled: false, sideEffectToolsEnabled: false, emit: () => undefined,
        createAgentSession: async (input) => { expect(input.projectCwd).toBe(project); return session },
      })
      const created = await worker.create()
      const turn = worker.submitTurn('turn_1', 'hello', [{
        blobId: 'blob_1', kind: 'file', name: 'notes.txt', mimeType: 'text/plain', size: attachmentBytes.length,
        sha256: createHash('sha256').update(attachmentBytes).digest('hex'), path: attachmentPath,
      }])
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0))
      await worker.interrupt('turn_1')
      expect((await turn).state).toBe('interrupted')
      expect(JSON.stringify(sent)).not.toContain(attachmentPath)
      expect(JSON.stringify(sent)).toContain('attachment text')
      expect((await worker.snapshot()).some((item) => item.kind === 'assistant' && item.text === 'done')).toBe(true)
      await worker.dispose()
      expect(order).toEqual(['compaction', 'branch', 'retry', 'bash', 'abort', 'dispose'])

      const uncertainSession: PiAgentSessionLike = {
        subscribe: () => () => undefined,
        sendUserMessage: async () => { throw new Error('transport lost after dispatch') },
        abortCompaction: () => undefined, abortBranchSummary: () => undefined, abortRetry: () => undefined, abortBash: () => undefined,
        abort: async () => undefined, dispose: () => undefined,
      }
      const uncertainWorker = new PiWorkerRuntime({
        hostSessionId: 'host_1', workerGeneration: 5, projectCwd: project, sessionFiles,
        modelProfile: { providerId: 'test', modelId: 'model', api: 'openai-completions', proxyBaseUrl: 'http://127.0.0.1:1', proxyToken: 'scoped', model: { name: 'Test', reasoning: false, input: ['text'], contextWindow: 1000, maxTokens: 100 } },
        permissionBrokerEnabled: false, sideEffectToolsEnabled: false, emit: () => undefined,
        createAgentSession: async () => uncertainSession,
      })
      await uncertainWorker.resume(created.nativeSessionRef)
      await expect(uncertainWorker.submitTurn('turn_unknown', 'hello', [])).rejects.toThrow('transport lost')
      await uncertainWorker.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
