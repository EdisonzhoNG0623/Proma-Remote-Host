import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { BlobStore } from '../attachments/blob-store.js'
import { SessionEventHub } from '../events/event-hub.js'
import { RuntimeFencingUnconfirmedError, SessionCoordinator, SessionCoordinatorError, computeTurnRequestDigest, type RemoteRuntimeAdapter, type RuntimeEvent } from './session-coordinator.js'
import { RuntimeIsolationStore } from './runtime-isolation-store.js'
import { SessionLockManager } from './session-lock.js'
import { SessionStore, type TurnPreparedWalRecord, type TurnStateWalRecord } from './session-store.js'

class FakeAdapter implements RemoteRuntimeAdapter {
  readonly kind = 'pi' as const
  readonly adapterMode = 'pi-sdk' as const
  submitCalls = 0
  disposeCalls = 0
  failDispose = false
  failForceDispose = false
  failSubmit = false
  failCreateUnfenced = false
  forceDisposeCalls = 0
  emitInteraction = false
  finishOnInterrupt = false
  private interrupted = false
  private finished = false
  interactionDeliveries: Array<{ runtimeRequestId: string }> = []
  lastAttachments: Array<{ path: string }> = []
  probe = async () => ({ runtimeKind: this.kind, adapterMode: this.adapterMode, version: 'test', digest: 'a'.repeat(64), available: true, features: { history: true, streaming: true, approvals: true, questions: true, interrupt: true, imageInput: true, fileInput: true } })
  private release: (() => void) | undefined
  constructor(private readonly nativeSessionRef = 'native-private-a') {}
  createSession = async () => { if (this.failCreateUnfenced) throw new RuntimeFencingUnconfirmedError('unfenced create'); return { nativeSessionRef: this.nativeSessionRef, workerGeneration: 1 } }
  resumeSession = async () => ({ nativeSessionRef: this.nativeSessionRef, workerGeneration: 2 })
  submitTurn = async (input: { attachments: Array<{ path: string }> }, emit: (event: RuntimeEvent) => void) => {
    this.submitCalls += 1
    this.lastAttachments = input.attachments
    if (this.failSubmit) throw new Error('turn transport lost')
    emit({ type: 'assistant.delta', payload: { itemId: 'assistant-a', delta: 'par' } })
    if (this.emitInteraction) emit({ type: 'interaction.requested', payload: { runtimeRequestId: 'native-request-private', workerGeneration: 1, kind: 'permission', prompt: 'Allow?', options: [] } })
    if (!this.interrupted && !this.finished) await new Promise<void>((resolve) => { this.release = resolve })
    emit({ type: 'assistant.completed', payload: { itemId: 'assistant-a', text: 'final' } })
    return { state: 'completed' as const }
  }
  interrupt = async () => { if (this.finishOnInterrupt) { this.interrupted = true; this.release?.() } }
  respondInteraction = async (input: { runtimeRequestId: string }) => { this.interactionDeliveries.push(input) }
  readSnapshot = async () => ({ items: [] })
  disposeSession = async () => { this.disposeCalls += 1; if (this.failDispose) throw new Error('dispose failed') }
  forceDisposeSession = async () => { this.forceDisposeCalls += 1; if (this.failForceDispose) throw new Error('force dispose failed') }
  finish() { this.finished = true; this.release?.() }
}

async function fixture(adapter = new FakeAdapter()) {
  const root = await mkdtemp(resolve(tmpdir(), 'proma-coordinator-'))
  const store = new SessionStore(root)
  const blobs = new BlobStore(root, store)
  const hub = new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 4), maximumReplayEvents: 64 })
  const coordinator = new SessionCoordinator({
    store, blobs, events: hub, locks: new SessionLockManager(resolve(root, 'locks')),
    adapters: [adapter], projectExists: async (projectId) => projectId === 'prj_alpha',
  })
  await coordinator.initialize()
  return { root, store, blobs, hub, coordinator, adapter }
}

async function waitForState(coordinator: SessionCoordinator, sessionId: string, clientTurnId: string, state: string) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const turn = await coordinator.turnByClientId('token-a', sessionId, clientTurnId)
    if (turn?.state === state) return turn
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`turn did not reach ${state}`)
}

describe('adapter-neutral session coordinator', () => {
  test('accepts durably, enforces one active writer, and deduplicates clientTurnId by digest', async () => {
    const { coordinator, adapter } = await fixture()
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const request = { clientTurnId: 'client-a', text: 'hello', attachments: [] as [], requestDigest: computeTurnRequestDigest('hello', []) }
    expect((await coordinator.submitTurn('token-a', session.hostSessionId, request)).state).toBe('accepted')
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { ...request, clientTurnId: 'client-b', requestDigest: computeTurnRequestDigest('other', []), text: 'other' })).rejects.toMatchObject({ code: 'turn_in_progress', statusCode: 409 })
    expect((await coordinator.submitTurn('token-a', session.hostSessionId, request)).turnId).toBe((await coordinator.turnByClientId('token-a', session.hostSessionId, 'client-a'))!.turnId)
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { ...request, text: 'changed', requestDigest: computeTurnRequestDigest('changed', []) })).rejects.toMatchObject({ code: 'client_turn_conflict', statusCode: 409 })
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, 'client-a', 'completed')
    expect(adapter.submitCalls).toBe(1)
    await coordinator.close()
  })

  test('fences a transport-lost runtime, records the turn unknown, and resumes only on a later explicit turn', async () => {
    const adapter = new FakeAdapter('native-transport-loss')
    adapter.failSubmit = true
    const { coordinator } = await fixture(adapter)
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const first = { clientTurnId: 'client-unknown', text: 'might run', attachments: [] as [], requestDigest: computeTurnRequestDigest('might run', []) }
    await coordinator.submitTurn('token-a', session.hostSessionId, first)
    expect((await waitForState(coordinator, session.hostSessionId, first.clientTurnId, 'unknown')).state).toBe('unknown')
    expect(adapter.disposeCalls).toBe(1)
    adapter.failSubmit = false
    const second = { clientTurnId: 'client-after-unknown', text: 'new explicit turn', attachments: [] as [], requestDigest: computeTurnRequestDigest('new explicit turn', []) }
    await coordinator.submitTurn('token-a', session.hostSessionId, second)
    await waitForState(coordinator, session.hostSessionId, second.clientTurnId, 'started')
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, second.clientTurnId, 'completed')
    await coordinator.close()
  })

  test('persists only stable completed items while partials remain replay-only', async () => {
    const { coordinator, adapter, hub } = await fixture()
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const before = hub.tailCursor(session.hostSessionId)
    const request = { clientTurnId: 'client-a', text: 'hello', attachments: [] as [], requestDigest: computeTurnRequestDigest('hello', []) }
    await coordinator.submitTurn('token-a', session.hostSessionId, request)
    await waitForState(coordinator, session.hostSessionId, 'client-a', 'started')
    expect(hub.replay(session.hostSessionId, before).some((event) => event.type === 'assistant.delta')).toBe(true)
    expect((await coordinator.snapshot('token-a', session.hostSessionId)).snapshot.items.some((item) => item.kind === 'assistant')).toBe(false)
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, 'client-a', 'completed')
    const response = await coordinator.snapshot('token-a', session.hostSessionId)
    expect(response.snapshot.items).toEqual([
      expect.objectContaining({ kind: 'user', text: 'hello' }),
      expect.objectContaining({ kind: 'assistant', text: 'final' }),
    ])
    expect(hub.replay(session.hostSessionId, response.tailCursor)).toEqual([])
    await coordinator.close()
  })

  test('persists and resolves interaction ownership without exposing runtime request ids', async () => {
    const adapter = new FakeAdapter()
    adapter.emitInteraction = true
    const { coordinator } = await fixture(adapter)
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const request = { clientTurnId: 'client-interaction', text: 'act', attachments: [] as [], requestDigest: computeTurnRequestDigest('act', []) }
    await coordinator.submitTurn('token-a', session.hostSessionId, request)
    let interaction: Awaited<ReturnType<SessionCoordinator['snapshot']>>['snapshot']['pendingInteractions'][number] | undefined
    for (let attempt = 0; attempt < 100 && !interaction; attempt += 1) {
      interaction = (await coordinator.snapshot('token-a', session.hostSessionId)).snapshot.pendingInteractions[0]
      if (!interaction) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(interaction).toBeDefined()
    expect(JSON.stringify(interaction)).not.toContain('native-request-private')
    await expect(coordinator.respondInteraction('token-b', interaction!.interactionId, { workerGeneration: 1, status: 'denied' })).rejects.toMatchObject({ code: 'interaction_not_found' })
    expect((await coordinator.respondInteraction('token-a', interaction!.interactionId, { workerGeneration: 1, status: 'denied' })).status).toBe('denied')
    expect(adapter.interactionDeliveries).toEqual([expect.objectContaining({ runtimeRequestId: 'native-request-private' })])
    expect((await coordinator.respondInteraction('token-a', interaction!.interactionId, { workerGeneration: 1, status: 'denied' })).status).toBe('stale')
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, 'client-interaction', 'completed')
    await coordinator.close()
  })

  test('durably stales unresolved interactions when their turn becomes terminal', async () => {
    const adapter = new FakeAdapter()
    adapter.emitInteraction = true
    const { coordinator } = await fixture(adapter)
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    await coordinator.submitTurn('token-a', session.hostSessionId, { clientTurnId: 'client-stale', text: 'act', attachments: [], requestDigest: computeTurnRequestDigest('act', []) })
    let interactionId: string | undefined
    for (let attempt = 0; attempt < 100 && !interactionId; attempt += 1) {
      interactionId = (await coordinator.snapshot('token-a', session.hostSessionId)).snapshot.pendingInteractions[0]?.interactionId
      if (!interactionId) await new Promise((resolve) => setTimeout(resolve, 5))
    }
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, 'client-stale', 'completed')
    expect((await coordinator.snapshot('token-a', session.hostSessionId)).snapshot.pendingInteractions).toEqual([])
    expect((await coordinator.respondInteraction('token-a', interactionId!, { workerGeneration: 1, status: 'denied' })).status).toBe('stale')
    expect(adapter.interactionDeliveries).toEqual([])
    await coordinator.close()
  })

  test('pins validated attachment bytes before adapter dispatch and releases only after snapshot commit', async () => {
    const { coordinator, adapter, blobs } = await fixture()
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const bytes = Buffer.from('attachment')
    const digest = createHash('sha256').update(bytes).digest('hex')
    const uploaded = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'a.txt', mimeType: 'text/plain', bytes, sha256: digest })
    const attachments = [{ blobId: uploaded.blobId, kind: 'file' as const, name: uploaded.name, mimeType: uploaded.mimeType, size: uploaded.size, sha256: uploaded.sha256 }]
    await coordinator.submitTurn('token-a', session.hostSessionId, { clientTurnId: 'client-attachment', text: 'read it', attachments, requestDigest: computeTurnRequestDigest('read it', attachments) })
    await waitForState(coordinator, session.hostSessionId, 'client-attachment', 'started')
    expect(adapter.lastAttachments).toHaveLength(1)
    expect(adapter.lastAttachments[0]!.path).toContain(session.hostSessionId)
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).some((name) => name.endsWith('.pin'))).toBe(true)
    adapter.finish()
    await waitForState(coordinator, session.hostSessionId, 'client-attachment', 'completed')
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
    await coordinator.close()
  })

  test('retains pinned attachments when startup cannot confirm runtime fencing', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'proma-startup-pins-'))
    const store = new SessionStore(root)
    const session = await store.create({ ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: 'native-startup-pins', workerGeneration: 1 })
    const blobs = new BlobStore(root, store)
    const bytes = Buffer.from('pinned')
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const uploaded = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'pinned.txt', mimeType: 'text/plain', bytes, sha256 })
    const descriptor = { blobId: uploaded.blobId, kind: 'file' as const, name: uploaded.name, mimeType: uploaded.mimeType, size: uploaded.size, sha256: uploaded.sha256 }
    const turnId = 'turn_startup_pins'
    await blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId, attachments: [descriptor] })
    const digest = computeTurnRequestDigest('pending', [descriptor])
    await store.append(session.hostSessionId, { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.prepared', turnId, clientTurnId: 'client_startup_pins', requestDigest: digest, text: 'pending', attachments: [descriptor], recordedAt: new Date().toISOString() })
    for (const state of ['accepted', 'dispatching', 'started'] as const) await store.append(session.hostSessionId, { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId, clientTurnId: 'client_startup_pins', requestDigest: digest, state, recordedAt: new Date().toISOString() })
    const adapter = new FakeAdapter('native-startup-pins')
    adapter.failForceDispose = true
    const failed = new SessionCoordinator({ store, blobs, events: new SessionEventHub({ bootId: 'boot-pins-a', secret: Buffer.alloc(32, 7) }), locks: new SessionLockManager(resolve(root, 'locks-a')), adapters: [adapter], projectExists: async () => true })
    await expect(failed.initialize()).rejects.toThrow('could not be fenced')
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).some((name) => name.endsWith('.pin'))).toBe(true)
    adapter.failForceDispose = false
    const recovered = new SessionCoordinator({ store, blobs, events: new SessionEventHub({ bootId: 'boot-pins-b', secret: Buffer.alloc(32, 8) }), locks: new SessionLockManager(resolve(root, 'locks-b')), adapters: [adapter], projectExists: async () => true })
    await recovered.initialize()
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
    await recovered.close()
  })

  test('recovers every nonterminal durable turn as unknown without calling an adapter', async () => {
    const adapter = new FakeAdapter('native-recovery')
    const { root, store, coordinator } = await fixture(adapter)
    await coordinator.close()
    const session = await store.create({ ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: 'native-recovery' })
    const prepared: TurnPreparedWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.prepared', turnId: 'turn-recovery', clientTurnId: 'client-recovery', requestDigest: computeTurnRequestDigest('do not replay', []), text: 'do not replay', attachments: [], recordedAt: new Date().toISOString() }
    const accepted: TurnStateWalRecord = { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId: prepared.turnId, clientTurnId: prepared.clientTurnId, requestDigest: prepared.requestDigest, state: 'accepted', recordedAt: new Date().toISOString() }
    await store.append(session.hostSessionId, prepared); await store.append(session.hostSessionId, accepted)
    const restarted = new SessionCoordinator({
      store: new SessionStore(root), blobs: new BlobStore(root, new SessionStore(root)),
      events: new SessionEventHub({ bootId: 'boot-b', secret: Buffer.alloc(32, 5) }), locks: new SessionLockManager(resolve(root, 'locks-2')),
      adapters: [adapter], projectExists: async () => true,
    })
    await restarted.initialize()
    expect((await restarted.turnByClientId('token-a', session.hostSessionId, 'client-recovery'))?.state).toBe('unknown')
    expect(adapter.submitCalls).toBe(0)
    const next = { clientTurnId: 'client-after-restart', text: 'new turn', attachments: [] as [], requestDigest: computeTurnRequestDigest('new turn', []) }
    await restarted.submitTurn('token-a', session.hostSessionId, next)
    await waitForState(restarted, session.hostSessionId, next.clientTurnId, 'started')
    expect(JSON.parse(await readFile(store.paths(session.hostSessionId).runtime, 'utf8')).workerGeneration).toBe(2)
    adapter.finish()
    await waitForState(restarted, session.hostSessionId, next.clientTurnId, 'completed')
    await restarted.close()
  })

  test('freezes new mutations and drains an in-flight accepted submit before shutdown disposal', async () => {
    const adapter = new FakeAdapter('native-shutdown')
    adapter.finishOnInterrupt = true
    const { coordinator, root } = await fixture(adapter)
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const request = { clientTurnId: 'client-shutdown', text: 'hello', attachments: [] as [], requestDigest: computeTurnRequestDigest('hello', []) }
    const submitting = coordinator.submitTurn('token-a', session.hostSessionId, request)
    const closing = coordinator.close()
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { ...request, clientTurnId: 'late' })).rejects.toMatchObject({ code: 'server_stopping' })
    expect((await submitting).state).toBe('accepted')
    await closing
    expect(adapter.submitCalls).toBe(0)
    expect(adapter.disposeCalls).toBe(1)
    expect((await new SessionStore(root).readWal(session.hostSessionId)).some((record) => record.type === 'turn.state' && record.state === 'failed')).toBe(true)
  })

  test('durably latches global isolation when create fails before returning a handle with fencing unconfirmed', async () => {
    const adapter = new FakeAdapter('native-unconfirmed-create')
    adapter.failCreateUnfenced = true
    const { coordinator, root } = await fixture(adapter)
    await expect(coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })).rejects.toThrow('unconfirmed fencing')
    expect((await readdir(resolve(root, 'runtime-isolation-failures'))).filter((name) => name.endsWith('.json'))).toHaveLength(1)
    adapter.failCreateUnfenced = false
    await expect(coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })).rejects.toMatchObject({ code: 'runtime_isolation_failed' })
    await coordinator.close()
    expect(adapter.forceDisposeCalls).toBe(1)
  })

  test('fails startup closed on a persisted unfenced runtime until an adapter confirms force fencing', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'proma-isolation-recovery-'))
    const store = new SessionStore(root)
    await new RuntimeIsolationStore(root).record({ hostSessionId: '00000000-0000-4000-8000-000000000001', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const dependencies = { store, blobs: new BlobStore(root, store), events: new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 6) }), locks: new SessionLockManager(resolve(root, 'locks')), projectExists: async () => true }
    await expect(new SessionCoordinator({ ...dependencies, adapters: [] }).initialize()).rejects.toThrow('requires an available fencing adapter')
    const adapter = new FakeAdapter()
    const recovered = new SessionCoordinator({ ...dependencies, adapters: [adapter] })
    await recovered.initialize()
    expect((await readdir(resolve(root, 'runtime-isolation-failures'))).filter((name) => name.endsWith('.json'))).toHaveLength(0)
    await recovered.close()
  })

  test('retains the native lock and binding when create rollback cannot dispose runtime', async () => {
    const adapter = new FakeAdapter('native-create-fault')
    const { coordinator, store, root } = await fixture(adapter)
    store.writeSnapshot = async () => { throw new Error('snapshot disk full') }
    adapter.failDispose = true
    adapter.failForceDispose = true
    await expect(coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })).rejects.toThrow('could not be safely disposed')
    const competing = new SessionLockManager(resolve(root, 'locks'))
    await expect(competing.acquire({ runtimeKind: 'pi', nativeSessionRef: 'native-create-fault' })).rejects.toMatchObject({ code: 'native_session_locked' })
    expect((await readdir(resolve(root, 'runtime-isolation-failures'))).filter((name) => name.endsWith('.json'))).toHaveLength(1)
    adapter.failDispose = false
    adapter.failForceDispose = false
    await coordinator.close()
    expect((await readdir(resolve(root, 'runtime-isolation-failures'))).filter((name) => name.endsWith('.json'))).toHaveLength(0)
  })

  test('never releases a native lock when runtime disposal fails during close', async () => {
    const adapter = new FakeAdapter('native-close-fault')
    const { coordinator, root } = await fixture(adapter)
    await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    adapter.failDispose = true
    adapter.failForceDispose = true
    await expect(coordinator.close()).rejects.toThrow('could not be safely disposed')
    const competing = new SessionLockManager(resolve(root, 'locks'))
    await expect(competing.acquire({ runtimeKind: 'pi', nativeSessionRef: 'native-close-fault' })).rejects.toMatchObject({ code: 'native_session_locked' })
    adapter.failDispose = false
    adapter.failForceDispose = false
    await coordinator.close()
  })

  test('disposes a resumed runtime before releasing its native lock when generation persistence fails', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'proma-resume-fault-'))
    const store = new SessionStore(root)
    const session = await store.create({ ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: 'native-resume-fault' })
    const adapter = new FakeAdapter('native-resume-fault')
    const locks = new SessionLockManager(resolve(root, 'locks'))
    const coordinator = new SessionCoordinator({ store, blobs: new BlobStore(root, store), events: new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 8) }), locks, adapters: [adapter], projectExists: async () => true })
    await coordinator.initialize()
    store.updateWorkerGeneration = async () => { throw new Error('disk full') }
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { clientTurnId: 'client-a', text: 'hello', attachments: [], requestDigest: computeTurnRequestDigest('hello', []) })).rejects.toThrow('disk full')
    expect(adapter.disposeCalls).toBe(1)
    const lock = await locks.acquire({ runtimeKind: 'pi', nativeSessionRef: 'native-resume-fault' })
    await lock.release()
    await coordinator.close()
  })

  test('atomically rejects an attachment set before adapter dispatch when any blob is invalid', async () => {
    const { coordinator, adapter } = await fixture()
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    const attachments = [{ blobId: 'blob_AAAAAAAAAAAAAAAAAAAAAA', kind: 'file' as const, name: 'missing.txt', mimeType: 'text/plain', size: 1, sha256: 'a'.repeat(64) }]
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { clientTurnId: 'client-missing', text: 'read', attachments, requestDigest: computeTurnRequestDigest('read', attachments) })).rejects.toMatchObject({ code: 'blob_not_found' })
    expect(adapter.submitCalls).toBe(0)
    expect(await coordinator.turnByClientId('token-a', session.hostSessionId, 'client-missing')).toBeUndefined()
    await coordinator.close()
  })

  test('fails before adapter dispatch when the request digest is invalid', async () => {
    const { coordinator, adapter } = await fixture()
    const session = await coordinator.createSession('token-a', { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    await expect(coordinator.submitTurn('token-a', session.hostSessionId, { clientTurnId: 'client-a', requestDigest: 'a'.repeat(64), text: 'hello', attachments: [] })).rejects.toBeInstanceOf(SessionCoordinatorError)
    expect(adapter.submitCalls).toBe(0)
    await coordinator.close()
  })
})
