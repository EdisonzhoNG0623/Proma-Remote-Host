import { createHash, randomUUID } from 'node:crypto'
import { decodeRemoteHostEvent } from '@proma/remote-host-protocol'
import type {
  RemoteAdapterMode,
  RemoteHostError,
  RemoteInteractionResponse,
  RemoteRuntimeCapability,
  RemoteRuntimeKind,
  RemoteSnapshotItem,
  RemoteSnapshotResponse,
  RemoteTurnAttachment,
  RemoteTurnRequest,
  RemoteTurnStatus,
} from '@proma/remote-host-protocol'
import type { BlobStore, PinnedAttachment } from '../attachments/blob-store.js'
import type { SessionEventHub } from '../events/event-hub.js'
import { InteractionBroker, type InteractionResponseInput, type RuntimeInteractionRequest } from '../interactions/interaction-broker.js'
import { SessionLockConflictError, type HeldSessionLock, type SessionLockManager } from './session-lock.js'
import {
  SessionStore,
  type InternalSessionRecord,
  type PublicSessionRecord,
  type SessionWalRecord,
  SessionStoreCorruptionError,
  type TimelineFinalWalRecord,
  type TurnPreparedWalRecord,
  type TurnStateWalRecord,
} from './session-store.js'
import { RuntimeIsolationStore } from './runtime-isolation-store.js'
import { TimelineReducer } from './timeline-reducer.js'

export interface RuntimeSessionHandle {
  nativeSessionRef: string
  workerGeneration: number
}

export interface RuntimeCreateSessionInput { hostSessionId: string; projectId: string }
export interface RuntimeResumeSessionInput extends RuntimeCreateSessionInput { nativeSessionRef: string }
export interface RuntimeTurnInput { hostSessionId: string; turnId: string; text: string; attachments: PinnedAttachment[] }
export interface RuntimeInterruptInput { hostSessionId: string; turnId: string }
export interface RuntimeInteractionDeliveryInput { hostSessionId: string; turnId: string; runtimeRequestId: string; workerGeneration: number; response: RemoteInteractionResponse }
export interface RuntimeSnapshotInput { hostSessionId: string }
export interface RuntimeSnapshot { items: RemoteSnapshotItem[] }
export interface RuntimeTurnResult { state: 'completed' | 'failed' | 'interrupted' | 'unknown'; error?: RemoteHostError; runtimeFenced?: boolean }

export type RuntimeEvent =
  | { type: 'assistant.delta' | 'thinking.delta'; payload: { itemId: string; delta: string } }
  | { type: 'assistant.completed' | 'thinking.completed'; payload: { itemId: string; text: string } }
  | { type: 'tool.started' | 'tool.progress' | 'tool.completed'; payload: { itemId: string; name: string; state: 'started' | 'running' | 'completed' | 'failed'; input?: unknown; output?: unknown; isError?: boolean } }
  | { type: 'interaction.requested'; payload: Omit<RuntimeInteractionRequest, 'sessionId' | 'turnId'> }
  | { type: 'plan.updated'; payload: { items: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> } }
  | { type: 'usage.updated'; payload: { inputTokens: number; outputTokens: number; costUsd?: number } }
  | { type: 'diagnostic'; payload: { severity: 'info' | 'warning' | 'error'; code: string; message: string } }

export interface RemoteRuntimeAdapter {
  readonly kind: RemoteRuntimeKind
  readonly adapterMode: RemoteAdapterMode
  probe(): Promise<RemoteRuntimeCapability>
  createSession(input: RuntimeCreateSessionInput): Promise<RuntimeSessionHandle>
  resumeSession(input: RuntimeResumeSessionInput): Promise<RuntimeSessionHandle>
  submitTurn(input: RuntimeTurnInput, emit: (event: RuntimeEvent) => void): Promise<RuntimeTurnResult>
  interrupt(input: RuntimeInterruptInput): Promise<void>
  respondInteraction(input: RuntimeInteractionDeliveryInput): Promise<void>
  readSnapshot(input: RuntimeSnapshotInput): Promise<RuntimeSnapshot>
  disposeSession(hostSessionId: string): Promise<void>
  forceDisposeSession(hostSessionId: string): Promise<void>
}

export class RuntimeFencingUnconfirmedError extends Error {
  readonly fencingUnconfirmed = true
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'RuntimeFencingUnconfirmedError' }
}

export class SessionCoordinatorError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message)
    this.name = 'SessionCoordinatorError'
  }
}

class SerialQueue {
  private tail = Promise.resolve()
  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}

interface RuntimeBinding {
  hostSessionId: string
  isolationFailureId?: string
  adapter: RemoteRuntimeAdapter
  lock: HeldSessionLock
  handle: RuntimeSessionHandle
}

interface SessionContext {
  record: PublicSessionRecord
  reducer: TimelineReducer
  broker: InteractionBroker
  queue: SerialQueue
  runtime?: RuntimeBinding
  commitFailed: boolean
}

function publicFromInternal(record: InternalSessionRecord): PublicSessionRecord {
  const { hostSessionId, projectId, runtimeKind, adapterMode, state, createdAt, updatedAt } = record.meta
  return { hostSessionId, projectId, runtimeKind, adapterMode, state, createdAt, updatedAt }
}

function assertWellFormed(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(index + 1); if (next < 0xdc00 || next > 0xdfff) throw new SessionCoordinatorError('invalid_request', 400, 'Malformed Unicode'); index += 1 }
    else if (code >= 0xdc00 && code <= 0xdfff) throw new SessionCoordinatorError('invalid_request', 400, 'Malformed Unicode')
  }
}

function canonicalAttachments(attachments: RemoteTurnAttachment[]) {
  return attachments.map(({ blobId, kind, name, mimeType, size, sha256 }) => ({ blobId, kind, name, mimeType, size, sha256 }))
}

export function computeTurnRequestDigest(text: string, attachments: RemoteTurnAttachment[]): string {
  return createHash('sha256').update(JSON.stringify({ text, attachments: canonicalAttachments(attachments) }), 'utf8').digest('hex')
}

function adapterKey(kind: RemoteRuntimeKind, mode: RemoteAdapterMode): string { return `${kind}:${mode}` }
function terminal(state: RemoteTurnStatus['state']): boolean { return state === 'completed' || state === 'failed' || state === 'interrupted' || state === 'unknown' }
function now(): string { return new Date().toISOString() }

function errorPayload(_error: unknown, code = 'runtime_failed'): RemoteHostError {
  const messages: Record<string, string> = {
    runtime_failed: 'Remote runtime failed',
    dispatch_setup_failed: 'Remote runtime dispatch could not be prepared',
  }
  return { code, message: messages[code] ?? 'Remote runtime operation failed', retryable: false }
}

function sanitizeRuntimeError(error: RemoteHostError | undefined): RemoteHostError | undefined {
  if (!error) return undefined
  const code = /^[A-Za-z0-9_.-]{1,100}$/.test(error.code) ? error.code : 'runtime_failed'
  return { code, message: 'Remote runtime reported an error', retryable: error.retryable === true }
}

export class SessionCoordinator {
  private readonly adapters = new Map<string, RemoteRuntimeAdapter>()
  private readonly contexts = new Map<string, SessionContext>()
  private readonly dispatches = new Set<Promise<void>>()
  private readonly orphanedBindings = new Set<RuntimeBinding>()
  private readonly unfencedRuntimes = new Set<{ hostSessionId: string; adapter: RemoteRuntimeAdapter; isolationFailureId?: string }>()
  private readonly isolation: RuntimeIsolationStore
  private fatalIsolationFailure = false
  private initialized = false
  private closing = false
  private activeMutations = 0
  private readonly mutationDrainers = new Set<() => void>()

  constructor(private readonly dependencies: {
    store: SessionStore
    blobs: BlobStore
    events: SessionEventHub
    locks: SessionLockManager
    adapters: RemoteRuntimeAdapter[]
    projectExists: (projectId: string) => Promise<boolean>
  }) {
    this.isolation = new RuntimeIsolationStore(dependencies.store.stateRoot())
    for (const adapter of dependencies.adapters) {
      const key = adapterKey(adapter.kind, adapter.adapterMode)
      if (this.adapters.has(key)) throw new Error(`Duplicate runtime adapter ${key}`)
      this.adapters.set(key, adapter)
    }
  }

  private runMutation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new SessionCoordinatorError('server_stopping', 503, 'Server is stopping'))
    this.activeMutations += 1
    let result: Promise<T>
    try { result = operation() } catch (error) { result = Promise.reject(error) }
    return result.finally(() => {
      this.activeMutations -= 1
      if (this.activeMutations === 0) { for (const resolve of this.mutationDrainers) resolve(); this.mutationDrainers.clear() }
    })
  }

  private async drainMutations(): Promise<void> {
    if (this.activeMutations === 0) return
    await new Promise<void>((resolve) => this.mutationDrainers.add(resolve))
  }

  beginShutdown(): void { this.closing = true }

  private async markIsolationFailure(hostSessionId: string, adapter: RemoteRuntimeAdapter): Promise<{ isolationFailureId?: string; persistenceError?: unknown }> {
    this.fatalIsolationFailure = true
    try {
      const failure = await this.isolation.record({ hostSessionId, runtimeKind: adapter.kind, adapterMode: adapter.adapterMode })
      return { isolationFailureId: failure.failureId }
    } catch (persistenceError) { return { persistenceError } }
  }

  private async disposeWithFence(adapter: RemoteRuntimeAdapter, hostSessionId: string): Promise<void> {
    try { await adapter.disposeSession(hostSessionId) }
    catch (disposeError) {
      try { await adapter.forceDisposeSession(hostSessionId) }
      catch (forceError) { throw new AggregateError([disposeError, forceError], 'Runtime could not be fenced or disposed') }
    }
  }

  private assertRuntimeIsolationHealthy(): void {
    if (this.fatalIsolationFailure) throw new SessionCoordinatorError('runtime_isolation_failed', 503, 'Runtime isolation requires operator intervention')
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    for (const failure of await this.isolation.list()) {
      const adapter = this.adapters.get(adapterKey(failure.runtimeKind, failure.adapterMode))
      if (!adapter) { this.fatalIsolationFailure = true; throw new Error('Persisted runtime isolation failure requires an available fencing adapter') }
      try { await adapter.forceDisposeSession(failure.hostSessionId); await this.isolation.resolve(failure.failureId) }
      catch (error) { this.fatalIsolationFailure = true; throw new AggregateError([error], 'Persisted runtime isolation failure could not be fenced') }
    }
    for (const internal of await this.dependencies.store.listAllInternal()) {
      const recoveryAdapter = this.adapters.get(adapterKey(internal.meta.runtimeKind, internal.meta.adapterMode))
      if (!recoveryAdapter) { this.fatalIsolationFailure = true; throw new Error('Persisted runtime session requires an available fencing adapter') }
      try { await recoveryAdapter.forceDisposeSession(internal.meta.hostSessionId) }
      catch (error) {
        const isolation = await this.markIsolationFailure(internal.meta.hostSessionId, recoveryAdapter)
        throw new AggregateError([error, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Persisted runtime session could not be fenced during startup')
      }
      const context = await this.loadContext(internal)
      const active = context.reducer.activeTurn()
      if (active) {
        const recoveryLock = await this.dependencies.locks.acquire({ runtimeKind: context.record.runtimeKind, nativeSessionRef: internal.runtime.nativeSessionRef })
        try {
          await this.append(context, {
            schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId: active.turnId,
            clientTurnId: active.clientTurnId, requestDigest: active.requestDigest, state: 'unknown',
            error: { code: 'interrupted_unconfirmed', message: 'Host restarted after turn acceptance; the turn was not replayed', retryable: false }, recordedAt: now(),
          })
          await this.dependencies.store.updateState(context.record.hostSessionId, 'unknown')
        } finally { await recoveryLock.release() }
      }
      await context.broker.invalidateSession(context.record.hostSessionId)
      await this.persistSnapshot(context)
      await this.dependencies.blobs.reconcileSession(context.record.hostSessionId, new Set())
    }
    this.initialized = true
  }

  private async loadContext(internal: InternalSessionRecord): Promise<SessionContext> {
    const record = publicFromInternal(internal)
    const records = await this.dependencies.store.readWal(record.hostSessionId)
    const reducer = new TimelineReducer(record, records)
    let context!: SessionContext
    const broker = new InteractionBroker({ append: async (walRecord) => { await this.dependencies.store.append(record.hostSessionId, walRecord); context.reducer.apply(walRecord) } })
    context = { record, reducer, broker, queue: new SerialQueue(), commitFailed: false }
    broker.hydrate(records)
    this.contexts.set(record.hostSessionId, context)
    return context
  }

  private async context(hostSessionId: string, principalId: string): Promise<SessionContext> {
    await this.initialize()
    await this.dependencies.store.getPublic(hostSessionId, principalId).catch((error) => {
      if (error instanceof SessionStoreCorruptionError) throw error
      throw new SessionCoordinatorError('session_not_found', 404, 'Session not found')
    })
    let context = this.contexts.get(hostSessionId)
    if (!context) context = await this.loadContext(await this.dependencies.store.getInternal(hostSessionId, principalId))
    return context
  }

  private adapter(kind: RemoteRuntimeKind, mode: RemoteAdapterMode): RemoteRuntimeAdapter {
    const adapter = this.adapters.get(adapterKey(kind, mode))
    if (!adapter) throw new SessionCoordinatorError('runtime_unavailable', 503, 'Runtime adapter is unavailable')
    return adapter
  }

  createSession(principalId: string, input: { projectId: string; runtimeKind: RemoteRuntimeKind; adapterMode: RemoteAdapterMode }): Promise<PublicSessionRecord> {
    return this.runMutation(() => this.createSessionInner(principalId, input))
  }

  private async createSessionInner(principalId: string, input: { projectId: string; runtimeKind: RemoteRuntimeKind; adapterMode: RemoteAdapterMode }): Promise<PublicSessionRecord> {
    await this.initialize()
    if (this.closing) throw new SessionCoordinatorError('server_stopping', 503, 'Server is stopping')
    this.assertRuntimeIsolationHealthy()
    if (!await this.dependencies.projectExists(input.projectId)) throw new SessionCoordinatorError('project_not_found', 404, 'Project not found')
    const expectedMode: RemoteAdapterMode = input.runtimeKind === 'pi' ? 'pi-sdk' : input.runtimeKind === 'claude-code' ? 'claude-agent-sdk' : 'codex-app-server'
    if (input.adapterMode !== expectedMode) throw new SessionCoordinatorError('invalid_request', 400, 'Runtime and adapter mode do not match')
    const adapter = this.adapter(input.runtimeKind, input.adapterMode)
    const hostSessionId = randomUUID()
    let handle: RuntimeSessionHandle
    try { handle = await adapter.createSession({ hostSessionId, projectId: input.projectId }) }
    catch (error) {
      if (error instanceof RuntimeFencingUnconfirmedError) {
        const isolation = await this.markIsolationFailure(hostSessionId, adapter)
        this.unfencedRuntimes.add({ hostSessionId, adapter, isolationFailureId: isolation.isolationFailureId })
        throw new AggregateError([error, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Runtime session creation had an unconfirmed fencing outcome')
      }
      throw error
    }
    if (!handle.nativeSessionRef || handle.nativeSessionRef.length > 16_384 || !Number.isSafeInteger(handle.workerGeneration) || handle.workerGeneration < 0) {
      try { await this.disposeWithFence(adapter, hostSessionId) }
      catch (cleanupError) {
        const isolation = await this.markIsolationFailure(hostSessionId, adapter)
        this.unfencedRuntimes.add({ hostSessionId, adapter, isolationFailureId: isolation.isolationFailureId })
        throw new AggregateError([new SessionCoordinatorError('runtime_protocol_error', 502, 'Runtime returned an invalid session handle'), cleanupError, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Invalid runtime could not be safely fenced')
      }
      throw new SessionCoordinatorError('runtime_protocol_error', 502, 'Runtime returned an invalid session handle')
    }
    let lock: HeldSessionLock | undefined
    let createdContext: SessionContext | undefined
    try {
      lock = await this.dependencies.locks.acquire({ runtimeKind: input.runtimeKind, nativeSessionRef: handle.nativeSessionRef })
      const record = await this.dependencies.store.create({ hostSessionId, ownerPrincipalId: principalId, projectId: input.projectId, runtimeKind: input.runtimeKind, adapterMode: input.adapterMode, nativeSessionRef: handle.nativeSessionRef, workerGeneration: handle.workerGeneration })
      createdContext = await this.loadContext(await this.dependencies.store.getInternal(record.hostSessionId, principalId))
      createdContext.runtime = { hostSessionId, adapter, lock, handle }
      await this.persistSnapshot(createdContext)
      return record
    } catch (error) {
      try { await this.disposeWithFence(adapter, hostSessionId) }
      catch (cleanupError) {
        const isolation = await this.markIsolationFailure(hostSessionId, adapter)
        if (lock) {
          const binding = { hostSessionId, adapter, lock, handle, isolationFailureId: isolation.isolationFailureId }
          if (createdContext) { createdContext.runtime = binding; createdContext.commitFailed = true }
          else this.orphanedBindings.add(binding)
        } else this.unfencedRuntimes.add({ hostSessionId, adapter, isolationFailureId: isolation.isolationFailureId })
        throw new AggregateError([error, cleanupError, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Created runtime could not be safely disposed')
      }
      if (createdContext) { createdContext.runtime = undefined; this.contexts.delete(hostSessionId) }
      if (lock) await lock.release()
      if (error instanceof SessionLockConflictError) throw new SessionCoordinatorError('native_session_locked', 409, 'Native session already has a writer')
      throw error
    }
  }

  async listSessions(principalId: string, filter: { projectId?: string; runtimeKind?: RemoteRuntimeKind } = {}): Promise<PublicSessionRecord[]> {
    await this.initialize()
    return this.dependencies.store.list(principalId, filter)
  }

  async getSession(principalId: string, hostSessionId: string): Promise<PublicSessionRecord> {
    await this.context(hostSessionId, principalId)
    return this.dependencies.store.getPublic(hostSessionId, principalId)
  }

  async snapshot(principalId: string, hostSessionId: string): Promise<RemoteSnapshotResponse> {
    const context = await this.context(hostSessionId, principalId)
    return context.queue.run(async () => ({ snapshot: context.reducer.snapshot(), tailCursor: this.dependencies.events.tailCursor(hostSessionId) }))
  }

  async turnByClientId(principalId: string, hostSessionId: string, clientTurnId: string): Promise<RemoteTurnStatus | undefined> {
    const context = await this.context(hostSessionId, principalId)
    return context.queue.run(async () => context.reducer.turnByClientId(clientTurnId))
  }

  submitTurn(principalId: string, hostSessionId: string, request: RemoteTurnRequest): Promise<RemoteTurnStatus> {
    return this.runMutation(() => this.submitTurnInner(principalId, hostSessionId, request))
  }

  private async submitTurnInner(principalId: string, hostSessionId: string, request: RemoteTurnRequest): Promise<RemoteTurnStatus> {
    const context = await this.context(hostSessionId, principalId)
    this.assertRuntimeIsolationHealthy()
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(request.clientTurnId) || request.text.length > 1_000_000 || request.attachments.length > 100) throw new SessionCoordinatorError('invalid_request', 400, 'Invalid turn request')
    assertWellFormed(request.text)
    const digest = computeTurnRequestDigest(request.text, request.attachments)
    if (digest !== request.requestDigest) throw new SessionCoordinatorError('request_digest_mismatch', 400, 'Turn request digest mismatch')
    let shouldDispatch = false
    let pinnedForDispatch: PinnedAttachment[] = []
    const accepted = await context.queue.run(async () => {
      if (context.commitFailed) throw new SessionCoordinatorError('session_commit_failed', 503, 'Session requires recovery')
      const duplicate = context.reducer.turnByClientId(request.clientTurnId)
      if (duplicate) {
        if (duplicate.requestDigest !== request.requestDigest) throw new SessionCoordinatorError('client_turn_conflict', 409, 'clientTurnId was used with a different request')
        return duplicate
      }
      if (context.reducer.activeTurn()) throw new SessionCoordinatorError('turn_in_progress', 409, 'Session already has an active turn')
      await this.ensureRuntime(context)
      const turnId = `turn_${randomUUID()}`
      let pinned: PinnedAttachment[] = []
      let acceptedDurable = false
      try {
        pinned = await this.dependencies.blobs.pinTurn({ principalId, sessionId: hostSessionId, turnId, attachments: request.attachments })
        pinnedForDispatch = pinned
        const prepared: TurnPreparedWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.prepared', turnId, clientTurnId: request.clientTurnId, requestDigest: request.requestDigest, text: request.text, attachments: canonicalAttachments(request.attachments), recordedAt: now() }
        await this.append(context, prepared)
        const state: TurnStateWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId, clientTurnId: request.clientTurnId, requestDigest: request.requestDigest, state: 'accepted', recordedAt: now() }
        await this.append(context, state)
        acceptedDurable = true
        await this.dependencies.store.updateState(hostSessionId, 'active')
        context.record.state = 'active'
        this.dependencies.events.publish(hostSessionId, { turnId, type: 'turn.accepted', payload: context.reducer.turnByClientId(request.clientTurnId)! })
        shouldDispatch = true
        return context.reducer.turnByClientId(request.clientTurnId)!
      } catch (error) {
        if (!acceptedDurable) await this.dependencies.blobs.releaseTurn(hostSessionId, turnId).catch(() => undefined)
        throw error
      }
    })
    if (shouldDispatch) {
      const task = new Promise<void>((resolve) => setTimeout(resolve, 0))
        .then(() => this.dispatch(context, request, pinnedForDispatch))
        .catch(async () => { context.commitFailed = true; await this.dependencies.store.updateState(context.record.hostSessionId, 'unknown').catch(() => undefined) })
      this.dispatches.add(task)
      void task.then(() => this.dispatches.delete(task), () => this.dispatches.delete(task))
    }
    return accepted
  }

  private async ensureRuntime(context: SessionContext): Promise<RuntimeBinding> {
    if (context.runtime) return context.runtime
    const internal = await this.dependencies.store.getInternal(context.record.hostSessionId)
    const adapter = this.adapter(context.record.runtimeKind, context.record.adapterMode)
    let lock: HeldSessionLock
    try { lock = await this.dependencies.locks.acquire({ runtimeKind: context.record.runtimeKind, nativeSessionRef: internal.runtime.nativeSessionRef }) }
    catch (error) {
      if (error instanceof SessionLockConflictError) throw new SessionCoordinatorError('native_session_locked', 409, 'Native session already has a writer')
      throw error
    }
    let resumedHandle: RuntimeSessionHandle | undefined
    try {
      resumedHandle = await adapter.resumeSession({ hostSessionId: context.record.hostSessionId, projectId: context.record.projectId, nativeSessionRef: internal.runtime.nativeSessionRef })
      if (resumedHandle.nativeSessionRef !== internal.runtime.nativeSessionRef) throw new Error('Runtime resumed a different native session')
      await this.dependencies.store.updateWorkerGeneration(context.record.hostSessionId, resumedHandle.workerGeneration)
      context.runtime = { hostSessionId: context.record.hostSessionId, adapter, lock, handle: resumedHandle }
      return context.runtime
    } catch (error) {
      if (error instanceof RuntimeFencingUnconfirmedError) {
        const isolation = await this.markIsolationFailure(context.record.hostSessionId, adapter)
        context.commitFailed = true
        context.runtime = {
          hostSessionId: context.record.hostSessionId, adapter, lock,
          handle: { nativeSessionRef: internal.runtime.nativeSessionRef, workerGeneration: internal.runtime.workerGeneration },
          isolationFailureId: isolation.isolationFailureId,
        }
        throw new AggregateError([error, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Runtime session resume had an unconfirmed fencing outcome')
      }
      if (resumedHandle) {
        try { await this.disposeWithFence(adapter, context.record.hostSessionId) }
        catch (cleanupError) {
          const isolation = await this.markIsolationFailure(context.record.hostSessionId, adapter)
          context.commitFailed = true
          context.runtime = { hostSessionId: context.record.hostSessionId, adapter, lock, handle: resumedHandle, isolationFailureId: isolation.isolationFailureId }
          throw new AggregateError([error, cleanupError, ...(isolation.persistenceError ? [isolation.persistenceError] : [])], 'Resumed runtime could not be safely disposed')
        }
      }
      await lock.release()
      throw error
    }
  }

  private async dispatch(context: SessionContext, request: RemoteTurnRequest, pinned: PinnedAttachment[]): Promise<void> {
    const turn = context.reducer.turnByClientId(request.clientTurnId)
    if (!turn || turn.state !== 'accepted') return
    if (this.closing) { await this.finishTurn(context, turn, { state: 'failed', error: { code: 'server_stopping', message: 'Server stopped before runtime dispatch', retryable: true } }); return }
    let runtime: RuntimeBinding
    try { runtime = await this.ensureRuntime(context) }
    catch (error) { await this.finishTurn(context, turn, { state: 'failed', error: errorPayload(error, 'dispatch_setup_failed') }); return }
    await context.queue.run(async () => {
      await this.append(context, { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId: turn.turnId, clientTurnId: turn.clientTurnId, requestDigest: turn.requestDigest, state: 'dispatching', recordedAt: now() })
    })
    let eventTail = Promise.resolve()
    let queuedEvents = 0
    let eventFailure: unknown
    const emit = (event: RuntimeEvent) => {
      if (eventFailure) return
      if (queuedEvents >= 1_024 || Buffer.byteLength(JSON.stringify(event), 'utf8') > 256 * 1024) { eventFailure = new Error('Runtime event queue exceeded bounds'); return }
      queuedEvents += 1
      eventTail = eventTail.then(() => context.queue.run(() => this.handleRuntimeEvent(context, turn.turnId, event))).catch((error) => { eventFailure = error }).finally(() => { queuedEvents -= 1 })
    }
    let result: RuntimeTurnResult
    if (this.closing) { await this.finishTurn(context, turn, { state: 'failed', error: { code: 'server_stopping', message: 'Server stopped before runtime dispatch', retryable: true } }); return }
    try {
      const resultPromise = runtime.adapter.submitTurn({ hostSessionId: context.record.hostSessionId, turnId: turn.turnId, text: request.text, attachments: pinned }, emit).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      await context.queue.run(async () => {
        await this.append(context, { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId: turn.turnId, clientTurnId: turn.clientTurnId, requestDigest: turn.requestDigest, state: 'started', recordedAt: now() })
        this.dependencies.events.publish(context.record.hostSessionId, { turnId: turn.turnId, type: 'turn.started', payload: context.reducer.turnByClientId(turn.clientTurnId)! })
      })
      const settled = await resultPromise
      if (!settled.ok) throw settled.error
      result = settled.value
      await eventTail
      if (eventFailure) throw eventFailure
    } catch (error) {
      result = { state: 'unknown', error: { code: 'turn_outcome_unknown', message: 'Runtime turn outcome is unknown', retryable: false } }
    }
    if (result.state === 'unknown' && !result.runtimeFenced) {
      try {
        await this.disposeWithFence(runtime.adapter, context.record.hostSessionId)
        result.runtimeFenced = true
      } catch {
        context.commitFailed = true
        if (!runtime.isolationFailureId) {
          const isolation = await this.markIsolationFailure(context.record.hostSessionId, runtime.adapter)
          runtime.isolationFailureId = isolation.isolationFailureId
        }
      }
    }
    await this.finishTurn(context, turn, result)
    if (result.state === 'unknown' && result.runtimeFenced && context.runtime === runtime) {
      await runtime.lock.release()
      context.runtime = undefined
    }
  }

  private async handleRuntimeEvent(context: SessionContext, turnId: string, event: RuntimeEvent): Promise<void> {
    if (event.type === 'interaction.requested') {
      if (event.payload.workerGeneration !== context.runtime?.handle.workerGeneration) throw new Error('Runtime interaction worker generation mismatch')
      const request = await context.broker.request({ sessionId: context.record.hostSessionId, turnId, ...event.payload })
      this.dependencies.events.publish(context.record.hostSessionId, { turnId, type: 'interaction.requested', payload: request })
      await this.persistSnapshot(context)
      return
    }
    const canonical = decodeRemoteHostEvent({ protocolVersion: 1, scope: 'session', sessionId: context.record.hostSessionId, turnId, cursor: 'validation', eventId: 'validation-event', occurredAt: now(), type: event.type, payload: event.payload })
    if (canonical.scope !== 'session') throw new Error('Runtime event scope mismatch')
    if (canonical.type === 'assistant.completed' || canonical.type === 'thinking.completed') {
      const item: RemoteSnapshotItem = { kind: canonical.type.startsWith('assistant') ? 'assistant' : 'thinking', id: canonical.payload.itemId, turnId, text: canonical.payload.text }
      const record: TimelineFinalWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'timeline.final', turnId, item, recordedAt: now() }
      await this.append(context, record)
      this.dependencies.events.publish(context.record.hostSessionId, { turnId, type: canonical.type, payload: canonical.payload })
      return
    }
    if (canonical.type === 'tool.completed') {
      const item: RemoteSnapshotItem = { kind: 'tool', id: canonical.payload.itemId, turnId, name: canonical.payload.name, state: canonical.payload.state, ...(canonical.payload.input === undefined ? {} : { input: canonical.payload.input }), ...(canonical.payload.output === undefined ? {} : { output: canonical.payload.output }), ...(canonical.payload.isError === undefined ? {} : { isError: canonical.payload.isError }) }
      await this.append(context, { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'timeline.final', turnId, item, recordedAt: now() })
      this.dependencies.events.publish(context.record.hostSessionId, { turnId, type: canonical.type, payload: canonical.payload })
      return
    }
    this.dependencies.events.publish(context.record.hostSessionId, { turnId, type: canonical.type, payload: canonical.payload } as never)
  }

  private async finishTurn(context: SessionContext, turn: RemoteTurnStatus, result: RuntimeTurnResult): Promise<void> {
    await context.queue.run(async () => {
      const state = result.state
      const staleInteractions = await context.broker.invalidateTurn(context.record.hostSessionId, turn.turnId)
      for (const response of staleInteractions) this.dependencies.events.publish(context.record.hostSessionId, { turnId: turn.turnId, type: 'interaction.resolved', payload: response })
      const safeError = sanitizeRuntimeError(result.error)
      const record: TurnStateWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId: turn.turnId, clientTurnId: turn.clientTurnId, requestDigest: turn.requestDigest, state, ...(safeError ? { error: safeError } : {}), recordedAt: now() }
      await this.append(context, record)
      const status = context.reducer.turnByClientId(turn.clientTurnId)!
      if (state === 'failed' || state === 'unknown') this.dependencies.events.publish(context.record.hostSessionId, { turnId: turn.turnId, type: 'turn.failed', payload: safeError ?? (state === 'unknown' ? { code: 'turn_outcome_unknown', message: 'Runtime turn outcome is unknown', retryable: false } : errorPayload(undefined)) })
      else this.dependencies.events.publish(context.record.hostSessionId, { turnId: turn.turnId, type: state === 'completed' ? 'turn.completed' : 'turn.interrupted', payload: status })
      try {
        await this.persistSnapshot(context)
        await this.dependencies.store.updateState(context.record.hostSessionId, state === 'completed' ? 'idle' : 'unknown')
        context.record.state = state === 'completed' ? 'idle' : 'unknown'
        if (state !== 'unknown' || result.runtimeFenced) await this.dependencies.blobs.releaseTurn(context.record.hostSessionId, turn.turnId)
      } catch {
        context.commitFailed = true
        await this.dependencies.store.updateState(context.record.hostSessionId, 'unknown').catch(() => undefined)
      }
    })
  }

  private async append(context: SessionContext, record: SessionWalRecord): Promise<void> {
    await this.dependencies.store.append(context.record.hostSessionId, record)
    context.reducer.apply(record)
  }

  private async persistSnapshot(context: SessionContext): Promise<void> {
    await this.dependencies.store.writeSnapshot(context.record.hostSessionId, { snapshot: context.reducer.snapshot(), tailCursor: this.dependencies.events.tailCursor(context.record.hostSessionId) })
  }

  respondInteraction(principalId: string, interactionId: string, input: InteractionResponseInput): Promise<RemoteInteractionResponse> {
    return this.runMutation(() => this.respondInteractionInner(principalId, interactionId, input))
  }

  private async respondInteractionInner(principalId: string, interactionId: string, input: InteractionResponseInput): Promise<RemoteInteractionResponse> {
    await this.initialize()
    const context = [...this.contexts.values()].find((candidate) => candidate.broker.requestFor(interactionId))
    if (!context) throw new SessionCoordinatorError('interaction_not_found', 404, 'Interaction not found')
    await this.dependencies.store.getPublic(context.record.hostSessionId, principalId).catch((error) => {
      if (error instanceof SessionStoreCorruptionError) throw error
      throw new SessionCoordinatorError('interaction_not_found', 404, 'Interaction not found')
    })
    return context.queue.run(async () => {
      const request = context.broker.requestFor(interactionId)!
      const active = context.reducer.activeTurn()
      if (!active || active.turnId !== request.turnId || !context.runtime || context.runtime.handle.workerGeneration !== request.workerGeneration) {
        const response = await context.broker.markStale(interactionId)
        this.dependencies.events.publish(context.record.hostSessionId, { turnId: request.turnId, type: 'interaction.resolved', payload: response })
        await this.persistSnapshot(context)
        return response
      }
      const prepared = await context.broker.prepareResponse(interactionId, input)
      if (!prepared.shouldDeliver) return prepared.response
      try {
        await context.runtime.adapter.respondInteraction({
          hostSessionId: context.record.hostSessionId,
          turnId: request.turnId,
          runtimeRequestId: prepared.runtimeRequestId!,
          workerGeneration: request.workerGeneration,
          response: prepared.response,
        })
      } catch {
        const stale = await context.broker.markStale(interactionId)
        this.dependencies.events.publish(context.record.hostSessionId, { turnId: request.turnId, type: 'interaction.resolved', payload: stale })
        await this.persistSnapshot(context)
        throw new SessionCoordinatorError('interaction_delivery_failed', 502, 'Interaction response delivery failed')
      }
      const response = await context.broker.commitPrepared(interactionId)
      this.dependencies.events.publish(context.record.hostSessionId, { turnId: request.turnId, type: 'interaction.resolved', payload: response })
      await this.persistSnapshot(context)
      return response
    })
  }

  interrupt(principalId: string, hostSessionId: string): Promise<RemoteTurnStatus> {
    return this.runMutation(() => this.interruptInner(principalId, hostSessionId))
  }

  private async interruptInner(principalId: string, hostSessionId: string): Promise<RemoteTurnStatus> {
    const context = await this.context(hostSessionId, principalId)
    const active = await context.queue.run(async () => context.reducer.activeTurn())
    if (!active) throw new SessionCoordinatorError('no_active_turn', 409, 'Session has no active turn')
    const runtime = await this.ensureRuntime(context)
    await runtime.adapter.interrupt({ hostSessionId, turnId: active.turnId })
    return active
  }

  subscribe(principalId: string, hostSessionId: string, cursor: string, listener: Parameters<SessionEventHub['subscribe']>[2]): Promise<() => void> {
    return this.context(hostSessionId, principalId).then(() => this.dependencies.events.subscribe(hostSessionId, cursor, listener))
  }

  async close(): Promise<void> {
    this.beginShutdown()
    await this.drainMutations()
    for (const context of this.contexts.values()) {
      const active = context.reducer.activeTurn()
      if (active && context.runtime) await context.runtime.adapter.interrupt({ hostSessionId: context.record.hostSessionId, turnId: active.turnId }).catch(() => undefined)
    }
    await Promise.allSettled([...this.dispatches])
    const closeErrors: unknown[] = []
    for (const context of this.contexts.values()) {
      const binding = context.runtime
      if (!binding) continue
      try {
        if (binding.isolationFailureId) await binding.adapter.forceDisposeSession(context.record.hostSessionId)
        else await this.disposeWithFence(binding.adapter, context.record.hostSessionId)
        if (binding.isolationFailureId) await this.isolation.resolve(binding.isolationFailureId)
        await binding.lock.release()
        if (context.runtime === binding) context.runtime = undefined
      } catch (error) {
        context.commitFailed = true
        if (!binding.isolationFailureId) {
          const isolation = await this.markIsolationFailure(context.record.hostSessionId, binding.adapter)
          binding.isolationFailureId = isolation.isolationFailureId
          if (isolation.persistenceError) closeErrors.push(isolation.persistenceError)
        }
        closeErrors.push(error)
      }
    }
    for (const binding of [...this.orphanedBindings]) {
      try {
        if (binding.isolationFailureId) await binding.adapter.forceDisposeSession(binding.hostSessionId)
        else await this.disposeWithFence(binding.adapter, binding.hostSessionId)
        if (binding.isolationFailureId) await this.isolation.resolve(binding.isolationFailureId)
        await binding.lock.release()
        this.orphanedBindings.delete(binding)
      } catch (error) {
        if (!binding.isolationFailureId) {
          const isolation = await this.markIsolationFailure(binding.hostSessionId, binding.adapter)
          binding.isolationFailureId = isolation.isolationFailureId
          if (isolation.persistenceError) closeErrors.push(isolation.persistenceError)
        }
        closeErrors.push(error)
      }
    }
    for (const runtime of [...this.unfencedRuntimes]) {
      try {
        if (runtime.isolationFailureId) await runtime.adapter.forceDisposeSession(runtime.hostSessionId)
        else await this.disposeWithFence(runtime.adapter, runtime.hostSessionId)
        if (runtime.isolationFailureId) await this.isolation.resolve(runtime.isolationFailureId)
        this.unfencedRuntimes.delete(runtime)
      } catch (error) {
        if (!runtime.isolationFailureId) {
          const isolation = await this.markIsolationFailure(runtime.hostSessionId, runtime.adapter)
          runtime.isolationFailureId = isolation.isolationFailureId
          if (isolation.persistenceError) closeErrors.push(isolation.persistenceError)
        }
        closeErrors.push(error)
      }
    }
    if (closeErrors.length > 0) throw new AggregateError(closeErrors, 'One or more runtime sessions could not be safely disposed')
  }
}
