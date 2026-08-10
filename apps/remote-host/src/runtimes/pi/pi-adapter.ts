import { isAbsolute } from 'node:path'
import type { RemoteRuntimeCapability, RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { ExecutorClient, ExecutorRequestOptions } from '../../executors/executor-client.js'
import type { FileService } from '../../projects/file-service.js'
import type { ProjectRegistry } from '../../projects/project-registry.js'
import type {
  RemoteRuntimeAdapter,
  RuntimeCreateSessionInput,
  RuntimeEvent,
  RuntimeInteractionDeliveryInput,
  RuntimeInterruptInput,
  RuntimeResumeSessionInput,
  RuntimeSessionHandle,
  RuntimeSnapshot,
  RuntimeSnapshotInput,
  RuntimeTurnInput,
  RuntimeTurnResult,
} from '../../sessions/session-coordinator.js'
import { RuntimeFencingUnconfirmedError } from '../../sessions/session-coordinator.js'
import { loadPiProjectInstructions } from './pi-project-instructions.js'
import type { PiModelProxyBroker, RunningPiModelProxy } from './pi-model-proxy.js'

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }

function decodeCapability(value: unknown): RemoteRuntimeCapability {
  if (!isRecord(value) || value.runtimeKind !== 'pi' || value.adapterMode !== 'pi-sdk' || value.version !== '0.82.1' || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest) || typeof value.available !== 'boolean' || !isRecord(value.features)) throw new Error('Invalid Pi capability response')
  const featureNames = ['history', 'streaming', 'approvals', 'questions', 'interrupt', 'imageInput', 'fileInput'] as const
  for (const name of featureNames) if (typeof value.features[name] !== 'boolean') throw new Error('Invalid Pi capability response')
  return value as unknown as RemoteRuntimeCapability
}

function decodeHandle(value: Record<string, unknown>): RuntimeSessionHandle {
  if (typeof value.nativeSessionRef !== 'string' || !isAbsolute(value.nativeSessionRef) || !Number.isSafeInteger(value.workerGeneration) || Number(value.workerGeneration) < 1) throw new Error('Invalid Pi session handle')
  return { nativeSessionRef: value.nativeSessionRef, workerGeneration: Number(value.workerGeneration) }
}

function decodeTurnResult(value: Record<string, unknown>): RuntimeTurnResult {
  if (value.state !== 'completed' && value.state !== 'failed' && value.state !== 'interrupted') throw new Error('Invalid Pi turn result')
  return { state: value.state }
}

function replacePrivatePath(value: unknown, projectCwd: string): unknown {
  if (typeof value === 'string') return value.split(projectCwd).join('.')
  if (Array.isArray(value)) return value.map((item) => replacePrivatePath(item, projectCwd))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replacePrivatePath(item, projectCwd)]))
  return value
}

const RUNTIME_EVENT_TYPES = new Set([
  'assistant.delta', 'thinking.delta', 'assistant.completed', 'thinking.completed',
  'tool.started', 'tool.progress', 'tool.completed', 'interaction.requested',
  'plan.updated', 'usage.updated', 'diagnostic',
])

function decodeRuntimeEvent(value: unknown, projectCwd: string): RuntimeEvent {
  if (!isRecord(value) || typeof value.type !== 'string' || !RUNTIME_EVENT_TYPES.has(value.type) || !isRecord(value.payload)) throw new Error('Invalid Pi runtime event')
  const sanitized = replacePrivatePath(value, projectCwd)
  return sanitized as RuntimeEvent
}

export interface PiRemoteRuntimeAdapterOptions {
  executor: ExecutorClient
  registry: Pick<ProjectRegistry, 'internalPath'>
  files: Pick<FileService, 'readText'>
  modelBroker?: PiModelProxyBroker
  modelProxy?: RunningPiModelProxy
  permissionBrokerEnabled: boolean
}

export class PiRemoteRuntimeAdapter implements RemoteRuntimeAdapter {
  readonly kind = 'pi' as const
  readonly adapterMode = 'pi-sdk' as const
  private readonly generations = new Map<string, number>()
  private readonly projects = new Map<string, string>()

  constructor(private readonly options: PiRemoteRuntimeAdapterOptions) {}

  async probe(): Promise<RemoteRuntimeCapability> {
    const result = await this.options.executor.request('runtime.probe', {}, 15_000)
    const capability = decodeCapability(result.capability)
    if (!this.options.modelBroker || !this.options.modelProxy) return { ...capability, available: false, unavailableReason: 'Pi model proxy is not configured', features: { ...capability.features, approvals: false, imageInput: false } }
    capability.features.approvals = capability.features.approvals && this.options.permissionBrokerEnabled
    capability.features.imageInput = this.options.modelBroker.config.model.input.includes('image')
    return capability
  }

  private async start(input: RuntimeCreateSessionInput | RuntimeResumeSessionInput): Promise<RuntimeSessionHandle> {
    if (!this.options.modelBroker || !this.options.modelProxy) throw new Error('Pi model proxy is not configured')
    const projectCwd = this.options.registry.internalPath(input.projectId)
    const projectInstructions = await loadPiProjectInstructions(input.projectId, this.options.files)
    this.options.modelBroker.revokeForSession(input.hostSessionId)
    const modelProfile = this.options.modelBroker.mint(input.hostSessionId, this.options.modelProxy.baseUrl)
    const method = 'nativeSessionRef' in input ? 'session.resume' as const : 'session.create' as const
    try {
      const result = await this.options.executor.request(method, {
        hostSessionId: input.hostSessionId, projectCwd, projectInstructions, modelProfile,
        ...('nativeSessionRef' in input ? { nativeSessionRef: input.nativeSessionRef } : {}),
      }, 30_000)
      const handle = decodeHandle(result)
      if ('nativeSessionRef' in input && handle.nativeSessionRef !== input.nativeSessionRef) throw new Error('Pi resumed a different native session')
      this.generations.set(input.hostSessionId, handle.workerGeneration)
      this.projects.set(input.hostSessionId, projectCwd)
      return handle
    } catch (error) {
      this.options.modelBroker.revokeForSession(input.hostSessionId)
      try { await this.options.executor.request('session.forceDispose', { hostSessionId: input.hostSessionId }, 15_000) }
      catch (fenceError) { throw new RuntimeFencingUnconfirmedError('Pi session start failed and could not be fenced', { cause: new AggregateError([error, fenceError]) }) }
      throw error
    }
  }

  createSession(input: RuntimeCreateSessionInput): Promise<RuntimeSessionHandle> { return this.start(input) }
  resumeSession(input: RuntimeResumeSessionInput): Promise<RuntimeSessionHandle> { return this.start(input) }

  async submitTurn(input: RuntimeTurnInput, emit: (event: RuntimeEvent) => void): Promise<RuntimeTurnResult> {
    const workerGeneration = this.generations.get(input.hostSessionId)
    const projectCwd = this.projects.get(input.hostSessionId)
    if (workerGeneration === undefined || !projectCwd) throw new Error('Pi runtime binding is unavailable')
    this.options.modelBroker?.touchSession(input.hostSessionId)
    const requestOptions: ExecutorRequestOptions = {
      onEvent: (envelope) => emit(decodeRuntimeEvent(envelope.event, projectCwd)),
    }
    try {
      const result = await this.options.executor.request('turn.submit', { ...input, workerGeneration }, requestOptions)
      return decodeTurnResult(result)
    } catch (error) {
      try {
        await this.forceDisposeSession(input.hostSessionId)
        return { state: 'unknown', runtimeFenced: true, error: { code: 'turn_outcome_unknown', message: 'Pi turn outcome is unknown', retryable: false } }
      } catch (fenceError) {
        throw new AggregateError([error, fenceError], 'Pi turn transport failed and runtime fencing was not confirmed')
      }
    }
  }

  async interrupt(input: RuntimeInterruptInput): Promise<void> {
    const workerGeneration = this.generations.get(input.hostSessionId)
    if (workerGeneration === undefined) throw new Error('Pi runtime binding is unavailable')
    await this.options.executor.request('turn.interrupt', { ...input, workerGeneration }, 15_000)
  }

  async respondInteraction(input: RuntimeInteractionDeliveryInput): Promise<void> {
    const workerGeneration = this.generations.get(input.hostSessionId)
    if (workerGeneration !== input.workerGeneration) throw new Error('Pi interaction generation is stale')
    await this.options.executor.request('interaction.respond', input as unknown as Record<string, unknown>, 15_000)
  }

  async readSnapshot(input: RuntimeSnapshotInput): Promise<RuntimeSnapshot> {
    const workerGeneration = this.generations.get(input.hostSessionId)
    if (workerGeneration === undefined) throw new Error('Pi runtime binding is unavailable')
    const result = await this.options.executor.request('session.snapshot', { hostSessionId: input.hostSessionId, workerGeneration }, 15_000)
    if (!Array.isArray(result.items) || result.items.length > 10_000) throw new Error('Invalid Pi runtime snapshot')
    return { items: result.items as RemoteSnapshotItem[] }
  }

  async disposeSession(hostSessionId: string): Promise<void> {
    this.options.modelBroker?.revokeForSession(hostSessionId)
    const workerGeneration = this.generations.get(hostSessionId)
    if (workerGeneration === undefined) { await this.forceDisposeSession(hostSessionId); return }
    await this.options.executor.request('session.dispose', { hostSessionId, workerGeneration }, 20_000)
    this.generations.delete(hostSessionId)
    this.projects.delete(hostSessionId)
  }

  async forceDisposeSession(hostSessionId: string): Promise<void> {
    this.options.modelBroker?.revokeForSession(hostSessionId)
    await this.options.executor.request('session.forceDispose', { hostSessionId }, 20_000)
    this.generations.delete(hostSessionId)
    this.projects.delete(hostSessionId)
  }
}
