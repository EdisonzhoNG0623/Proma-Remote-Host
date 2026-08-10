import type { RemoteRuntimeCapability, RemoteSnapshotItem } from '@proma/remote-host-protocol'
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
import { CodexApprovalBroker } from './codex-approval-broker.js'
import { codexCapability } from './codex-capability.js'
import { CodexEventMapper } from './codex-event-mapper.js'
import { type CodexProcessBroker, CodexAppServerBroker } from './codex-process-broker.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface SessionBinding {
  hostSessionId: string
  processBroker: CodexProcessBroker
  threadId: string
  workerGeneration: number
  eventMapper: CodexEventMapper | undefined
  approvalBroker: CodexApprovalBroker | undefined
}

export interface CodexRemoteRuntimeAdapterOptions {
  approvalTimeoutMs?: number
  permissionBrokerEnabled?: boolean
  /** In tests, inject a factory that returns fake brokers. */
  processBrokerFactory?: () => CodexProcessBroker
}

export class CodexRemoteRuntimeAdapter implements RemoteRuntimeAdapter {
  readonly kind = 'codex' as const
  readonly adapterMode = 'codex-app-server' as const
  private readonly sessions = new Map<string, SessionBinding>()

  constructor(private readonly options: CodexRemoteRuntimeAdapterOptions = {}) {}

  async probe(): Promise<RemoteRuntimeCapability> {
    const broker = this.options.processBrokerFactory?.() ?? new CodexAppServerBroker()
    try {
      await broker.probe()
      return codexCapability(true)
    } catch (error) {
      return codexCapability(false, error instanceof Error ? error.message : 'Codex runtime probe failed')
    } finally {
      if (!this.options.processBrokerFactory) broker.dispose()
    }
  }

  async createSession(input: RuntimeCreateSessionInput): Promise<RuntimeSessionHandle> {
    return this.startSession(input.hostSessionId)
  }

  async resumeSession(input: RuntimeResumeSessionInput): Promise<RuntimeSessionHandle> {
    const existing = this.sessions.get(input.hostSessionId)
    if (!existing) throw new Error('Codex session binding not found')
    existing.workerGeneration += 1
    return { nativeSessionRef: existing.threadId, workerGeneration: existing.workerGeneration }
  }

  async submitTurn(input: RuntimeTurnInput, emit: (event: RuntimeEvent) => void): Promise<RuntimeTurnResult> {
    const binding = this.sessions.get(input.hostSessionId)
    if (!binding) throw new Error('Codex runtime binding is unavailable')

    const { processBroker, threadId, workerGeneration } = binding

    const eventMapper = new CodexEventMapper({ turnId: input.turnId, emit })
    binding.eventMapper = eventMapper

    const approvalBroker = new CodexApprovalBroker({
      enabled: this.options.permissionBrokerEnabled ?? false,
      timeoutMs: this.options.approvalTimeoutMs ?? 60_000,
      workerGeneration,
      emit: (turnId, event) => emit(event),
    })
    binding.approvalBroker = approvalBroker
    approvalBroker.setTurn(input.turnId)

    let turnResolve: (value: RuntimeTurnResult) => void
    let turnReject: (error: Error) => void
    const turnDone = new Promise<RuntimeTurnResult>((resolve, reject) => {
      turnResolve = resolve
      turnReject = reject
    })

    processBroker.onEvent({
      notification: (method: string, params: unknown) => {
        // Handle requestUserInput before the event mapper
        const userInputRequest = eventMapper.extractUserInputRequest(method, params)
        if (userInputRequest && approvalBroker) {
          void approvalBroker.requestApproval(userInputRequest.prompt, userInputRequest.options).then((allowed) => {
            if (allowed) {
              processBroker.respondUserInput(userInputRequest.runtimeRequestId, {
                status: 'allowed',
                workerGeneration: userInputRequest.workerGeneration,
              })
            }
          })
          return
        }

        eventMapper.handleNotification(method, params)

        // Check for turn completion
        if (method === 'turns/completed') {
          approvalBroker?.close()
          turnResolve({ state: 'completed' })
        } else if (method === 'turns/failed') {
          approvalBroker?.close()
          turnResolve({ state: 'failed', error: { code: 'codex_turn_failed', message: 'Codex turn failed', retryable: false } })
        } else if (method === 'turns/interrupted') {
          approvalBroker?.close()
          turnResolve({ state: 'interrupted' })
        }
      },
      exit: (_code: number | null) => {
        approvalBroker?.close()
        turnReject(new Error('Codex process exited unexpectedly'))
      },
    })

    try {
      await processBroker.sendTurn(threadId, input.text)
      const result = await turnDone
      return result
    } catch (error) {
      approvalBroker?.close()
      try {
        await this.forceDisposeSession(input.hostSessionId)
        return { state: 'unknown', runtimeFenced: true, error: { code: 'turn_outcome_unknown', message: 'Codex turn outcome is unknown', retryable: false } }
      } catch (fenceError) {
        throw new AggregateError([error, fenceError], 'Codex turn transport failed and runtime fencing was not confirmed')
      }
    }
  }

  async interrupt(input: RuntimeInterruptInput): Promise<void> {
    const binding = this.sessions.get(input.hostSessionId)
    if (!binding) throw new Error('Codex runtime binding is unavailable')
    binding.approvalBroker?.denyTurn(input.turnId)
    await binding.processBroker.interrupt(binding.threadId, input.turnId)
  }

  async respondInteraction(input: RuntimeInteractionDeliveryInput): Promise<void> {
    const binding = this.sessions.get(input.hostSessionId)
    if (!binding || !binding.approvalBroker) throw new Error('Codex runtime binding is unavailable')
    binding.approvalBroker.respond(input.runtimeRequestId, input.turnId, input.workerGeneration, input.response)
  }

  async readSnapshot(input: RuntimeSnapshotInput): Promise<RuntimeSnapshot> {
    const binding = this.sessions.get(input.hostSessionId)
    if (!binding) throw new Error('Codex runtime binding is unavailable')
    const history = await binding.processBroker.readHistory(binding.threadId)
    if (!binding.eventMapper) {
      // Rebuild from history without live event mapper
      const mapper = new CodexEventMapper({ turnId: '', emit: () => undefined })
      const items = mapper.rebuildFromHistory(history)
      return { items }
    }
    const items = binding.eventMapper.rebuildFromHistory(history)
    return { items }
  }

  async disposeSession(hostSessionId: string): Promise<void> {
    const binding = this.sessions.get(hostSessionId)
    if (!binding) return
    binding.approvalBroker?.close()
    binding.processBroker.dispose()
    this.sessions.delete(hostSessionId)
  }

  async forceDisposeSession(hostSessionId: string): Promise<void> {
    const binding = this.sessions.get(hostSessionId)
    if (!binding) return
    binding.approvalBroker?.close()
    binding.processBroker.dispose()
    this.sessions.delete(hostSessionId)
  }

  private async startSession(hostSessionId: string): Promise<RuntimeSessionHandle> {
    const processBroker = this.options.processBrokerFactory?.() ?? new CodexAppServerBroker()
    try {
      await processBroker.spawn()
      const threadId = await processBroker.createThread()
      const workerGeneration = 1
      this.sessions.set(hostSessionId, { hostSessionId, processBroker, threadId, workerGeneration, eventMapper: undefined, approvalBroker: undefined })
      return { nativeSessionRef: threadId, workerGeneration }
    } catch (error) {
      processBroker.dispose()
      try {
        processBroker.dispose()
      } catch (fenceError) {
        throw new RuntimeFencingUnconfirmedError('Codex session start failed and could not be fenced', { cause: new AggregateError([error, fenceError]) })
      }
      throw error
    }
  }
}
