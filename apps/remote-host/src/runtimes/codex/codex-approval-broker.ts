import { randomUUID } from 'node:crypto'
import type { RemoteInteractionResponse } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'

interface PendingApproval {
  turnId: string
  workerGeneration: number
  resolve(allowed: boolean): void
  timer: ReturnType<typeof setTimeout>
}

export interface CodexApprovalBrokerOptions {
  enabled: boolean
  timeoutMs: number
  workerGeneration: number
  emit: (turnId: string, event: RuntimeEvent) => void
}

export class CodexApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>()
  private currentTurnId: string | undefined
  private closed = false

  constructor(private readonly options: CodexApprovalBrokerOptions) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error('Invalid Codex approval broker options')
  }

  setTurn(turnId: string | undefined): void {
    this.currentTurnId = turnId
  }

  async requestApproval(prompt: string, options: Array<{ id: string; label: string }>): Promise<boolean> {
    if (this.closed || !this.currentTurnId) return false

    const runtimeRequestId = randomUUID()
    const turnId = this.currentTurnId
    const allowed = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(runtimeRequestId)
        resolve(false)
      }, this.options.timeoutMs)
      this.pending.set(runtimeRequestId, { turnId, workerGeneration: this.options.workerGeneration, resolve, timer })
    })

    this.options.emit(turnId, {
      type: 'interaction.requested',
      payload: {
        runtimeRequestId,
        workerGeneration: this.options.workerGeneration,
        kind: 'question',
        prompt,
        options,
      },
    })

    return allowed
  }

  respond(runtimeRequestId: string, turnId: string, workerGeneration: number, response: RemoteInteractionResponse): boolean {
    const pending = this.pending.get(runtimeRequestId)
    if (!pending || pending.turnId !== turnId || pending.workerGeneration !== workerGeneration) return false
    this.pending.delete(runtimeRequestId)
    clearTimeout(pending.timer)

    if (response.status === 'allowed') {
      pending.resolve(true)
      return true
    }

    pending.resolve(false)
    return true
  }

  denyTurn(turnId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.turnId !== turnId) continue
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(false)
    }
    if (this.currentTurnId === turnId) this.currentTurnId = undefined
  }

  close(): void {
    this.closed = true
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      clearTimeout(pending.timer)
      pending.resolve(false)
    }
    this.currentTurnId = undefined
  }

  pendingCount(): number {
    return this.pending.size
  }
}
