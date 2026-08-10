import { resolve } from 'node:path'
import type { RemoteRuntimeCapability } from '@proma/remote-host-protocol'
import type { ExecutorRequest, ExecutorStreamEventInput } from '../../executors/executor-contract.js'
import { ExecutorRequestError } from '../../executors/executor-server.js'
import { probePiCapability } from './pi-capability.js'
import { PiGenerationStore } from './pi-generation-store.js'
import type { PiWorkerModelProfile } from './pi-model-proxy.js'
import { PiWorkerLedger } from './pi-worker-ledger.js'
import { PiWorkerFencingError, PiWorkerProcess } from './pi-worker-process.js'

interface ActiveWorker { process: PiWorkerProcess; generation: number }
const ID = /^[A-Za-z0-9_-]{1,200}$/
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function identifier(value: unknown): string { if (typeof value !== 'string' || !ID.test(value)) throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request'); return value }
function generation(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 1) throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request'); return Number(value) }
function projectPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4_096 || resolve(value) !== value || (process.platform === 'linux' && !value.startsWith('/opt/ai/projects/'))) throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request')
  return value
}

export interface PiExecutorSupervisorOptions {
  runtimeStateRoot: string
  /** Unsafe-dev only. Production must replace this with FD passing or executor-owned staging. */
  attachmentStateRoot?: string
  permissionBrokerEnabled: boolean
  sideEffectToolsEnabled: boolean
  patchFiles?: { piAi: string; piCodingAgent: string }
  executable?: string
  entrypoint?: string
}

export class PiExecutorSupervisor {
  private readonly workers = new Map<string, ActiveWorker>()
  private readonly lifecycleTails = new Map<string, Promise<void>>()
  private readonly generations: PiGenerationStore
  private readonly ledger: PiWorkerLedger
  private accepting = true
  private fatalIsolationReason: string | undefined

  constructor(private readonly options: PiExecutorSupervisorOptions) {
    if (options.sideEffectToolsEnabled) throw new Error('Pi side-effect tools remain disabled until sandboxing and interaction acknowledgements are provisioned')
    this.generations = new PiGenerationStore(options.runtimeStateRoot)
    this.ledger = new PiWorkerLedger(options.runtimeStateRoot)
  }

  async recoverStaleWorkers(): Promise<void> {
    this.accepting = false
    try {
      for (const hostSessionId of await this.ledger.sessionIds()) await this.ledger.forceDispose(hostSessionId)
      this.accepting = true
    } catch (error) {
      this.fatalIsolationReason = 'Pi executor startup fencing failed'
      throw error
    }
  }

  async probe(): Promise<RemoteRuntimeCapability> {
    return probePiCapability({
      permissionBrokerEnabled: this.options.permissionBrokerEnabled && this.options.sideEffectToolsEnabled,
      modelProxyConfigured: true,
      patchFiles: this.options.patchFiles,
      imageInput: false,
      fileInput: true,
    })
  }

  private runLifecycle<T>(hostSessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTails.get(hostSessionId) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(() => undefined, () => undefined)
    this.lifecycleTails.set(hostSessionId, tail)
    void tail.finally(() => { if (this.lifecycleTails.get(hostSessionId) === tail) this.lifecycleTails.delete(hostSessionId) })
    return result
  }

  private assertAbsent(hostSessionId: string): void {
    if (this.workers.has(hostSessionId)) throw new ExecutorRequestError('runtime_session_exists', 'Runtime session already exists')
  }

  private active(hostSessionId: string, expectedGeneration?: number): ActiveWorker {
    const worker = this.workers.get(hostSessionId)
    if (!worker || (expectedGeneration !== undefined && worker.generation !== expectedGeneration)) throw new ExecutorRequestError('runtime_session_unavailable', 'Runtime session is unavailable')
    return worker
  }

  private async start(payload: Record<string, unknown>, resume: boolean): Promise<Record<string, unknown>> {
    const hostSessionId = identifier(payload.hostSessionId)
    if (!this.accepting || this.fatalIsolationReason) throw new ExecutorRequestError('runtime_isolation_failed', 'Runtime isolation requires executor restart')
    this.assertAbsent(hostSessionId)
    if (await this.ledger.has(hostSessionId)) throw new ExecutorRequestError('runtime_session_requires_fence', 'Runtime session requires fencing')
    const workerGeneration = await this.generations.next()
    const projectCwd = projectPath(payload.projectCwd)
    const projectInstructions = payload.projectInstructions === undefined ? undefined : typeof payload.projectInstructions === 'string' && Buffer.byteLength(payload.projectInstructions, 'utf8') <= 512 * 1024 ? payload.projectInstructions : (() => { throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request') })()
    if (!isRecord(payload.modelProfile)) throw new ExecutorRequestError('runtime_model_unavailable', 'Runtime model is unavailable')
    const nativeSessionRef = resume ? typeof payload.nativeSessionRef === 'string' ? payload.nativeSessionRef : (() => { throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request') })() : undefined
    let registered = false
    try {
      const worker = await PiWorkerProcess.start({
        runtimeStateRoot: this.options.runtimeStateRoot, projectCwd, hostSessionId, workerGeneration,
        projectInstructions, modelProfile: payload.modelProfile as unknown as PiWorkerModelProfile,
        permissionBrokerEnabled: this.options.permissionBrokerEnabled,
        sideEffectToolsEnabled: this.options.sideEffectToolsEnabled,
        nativeSessionRef, executable: this.options.executable, entrypoint: this.options.entrypoint,
        onSpawn: async (pid) => {
          await this.ledger.register(hostSessionId, pid, workerGeneration)
          registered = true
          if (!this.accepting) throw new Error('Pi executor stopped admitting workers during initialization')
        },
      })
      this.workers.set(hostSessionId, { process: worker, generation: workerGeneration })
      return { nativeSessionRef: worker.nativeSessionRef, workerGeneration }
    } catch (error) {
      if (error instanceof PiWorkerFencingError) {
        this.workers.set(hostSessionId, { process: error.worker, generation: workerGeneration })
        this.accepting = false
        this.fatalIsolationReason = 'Pi worker fencing was not confirmed'
        throw error
      }
      if (registered) {
        try { await this.ledger.forceDispose(hostSessionId) }
        catch (fenceError) {
          this.accepting = false
          this.fatalIsolationReason = 'Pi worker ledger fencing was not confirmed'
          throw new AggregateError([error, fenceError], 'Pi worker initialization failed and ledger fencing was not confirmed')
        }
      }
      throw error
    }
  }

  async handleRequest(request: ExecutorRequest, emit: (event: ExecutorStreamEventInput) => void): Promise<Record<string, unknown>> {
    const payload = request.payload
    if (request.method === 'runtime.probe') {
      const capability = await this.probe()
      return { capability: this.accepting && !this.fatalIsolationReason ? capability : { ...capability, available: false, unavailableReason: this.fatalIsolationReason ?? 'Pi executor is not accepting sessions', features: { ...capability.features, approvals: false } } }
    }
    if (request.method === 'session.create') { const hostSessionId = identifier(payload.hostSessionId); return this.runLifecycle(hostSessionId, () => this.start(payload, false)) }
    if (request.method === 'session.resume') { const hostSessionId = identifier(payload.hostSessionId); return this.runLifecycle(hostSessionId, () => this.start(payload, true)) }
    const hostSessionId = identifier(payload.hostSessionId)
    if (request.method === 'session.forceDispose') { await this.runLifecycle(hostSessionId, () => this.forceDispose(hostSessionId)); return {} }
    if (!this.accepting || this.fatalIsolationReason) throw new ExecutorRequestError('runtime_isolation_failed', 'Runtime isolation requires executor restart')
    const expectedGeneration = payload.workerGeneration === undefined ? undefined : generation(payload.workerGeneration)
    const active = this.active(hostSessionId, expectedGeneration)
    if (request.method === 'turn.submit') {
      const turnId = identifier(payload.turnId)
      const text = typeof payload.text === 'string' && payload.text.length <= 1_000_000 ? payload.text : (() => { throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request') })()
      if (!Array.isArray(payload.attachments)) throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request')
      if (!this.options.attachmentStateRoot && payload.attachments.length > 0) throw new ExecutorRequestError('runtime_attachments_unavailable', 'Runtime attachments are unavailable')
      const attachmentRoot = this.options.attachmentStateRoot ? resolve(this.options.attachmentStateRoot, 'sessions', hostSessionId, 'attachments', 'blobs') : undefined
      const attachments = payload.attachments.map((attachment) => {
        if (!isRecord(attachment) || typeof attachment.blobId !== 'string' || typeof attachment.path !== 'string' || !attachmentRoot || resolve(attachment.path) !== resolve(attachmentRoot, `${attachment.blobId}.blob`)) throw new ExecutorRequestError('invalid_runtime_attachment', 'Invalid runtime attachment')
        return attachment
      })
      const result = await active.process.submitTurn(turnId, text, attachments as never, (event) => emit({ hostSessionId, turnId, workerGeneration: active.generation, event: event as unknown as Record<string, unknown> }))
      return { ...result }
    }
    if (request.method === 'turn.interrupt') { await active.process.interrupt(identifier(payload.turnId)); return {} }
    if (request.method === 'interaction.respond') {
      if (!isRecord(payload.response)) throw new ExecutorRequestError('invalid_runtime_request', 'Invalid runtime request')
      await active.process.respondInteraction(identifier(payload.turnId), identifier(payload.runtimeRequestId), generation(payload.workerGeneration), payload.response as never)
      return {}
    }
    if (request.method === 'session.snapshot') return { items: await active.process.snapshot() }
    if (request.method === 'session.dispose') { await this.runLifecycle(hostSessionId, () => this.dispose(hostSessionId)); return {} }
    throw new ExecutorRequestError('runtime_method_unsupported', 'Runtime method is unsupported')
  }

  async dispose(hostSessionId: string): Promise<void> {
    const active = this.workers.get(hostSessionId)
    if (!active) {
      if (await this.ledger.has(hostSessionId)) throw new Error('Pi worker is not attached; force fencing is required')
      return
    }
    await active.process.dispose()
    await this.ledger.remove(hostSessionId, active.generation)
    this.workers.delete(hostSessionId)
  }

  async forceDispose(hostSessionId: string): Promise<void> {
    const active = this.workers.get(hostSessionId)
    const hasLedgerRecord = await this.ledger.has(hostSessionId)
    if (hasLedgerRecord) await this.ledger.forceDispose(hostSessionId)
    else if (active) await active.process.forceDispose()
    this.workers.delete(hostSessionId)
  }

  async forceAll(): Promise<void> {
    this.accepting = false
    const errors: unknown[] = []
    const sessionIds = new Set([...this.workers.keys(), ...await this.ledger.sessionIds()])
    for (const hostSessionId of sessionIds) {
      try { await this.forceDispose(hostSessionId) } catch (error) { errors.push(error) }
    }
    if (errors.length > 0) {
      this.fatalIsolationReason = 'Pi executor could not fence workers after control disconnect'
      throw new AggregateError(errors, 'Pi executor could not force fence all workers')
    }
  }

  async close(): Promise<void> {
    this.accepting = false
    const errors: unknown[] = []
    const sessionIds = new Set([...this.workers.keys(), ...await this.ledger.sessionIds()])
    for (const hostSessionId of sessionIds) {
      try {
        if (this.workers.has(hostSessionId)) await this.dispose(hostSessionId)
        else await this.forceDispose(hostSessionId)
      } catch (error) { try { await this.forceDispose(hostSessionId) } catch (forceError) { errors.push(error, forceError) } }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Pi executor could not fence all workers')
  }
}
