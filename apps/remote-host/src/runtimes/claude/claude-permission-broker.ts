import { randomUUID } from 'node:crypto'
import type { RemoteInteractionResponse } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'

const READ_ONLY_TOOLS = new Set(['Read', 'read', 'Grep', 'grep', 'Glob', 'glob', 'LS', 'ls', 'Bash', 'bash'])

interface PendingApproval {
  turnId: string
  workerGeneration: number
  resolve(allowed: boolean): void
  timer: ReturnType<typeof setTimeout>
}

export interface ClaudePermissionBrokerOptions {
  hostSessionId: string
  workerGeneration: number
  enabled: boolean
  timeoutMs: number
  projectCwd: string
  emit: (turnId: string, event: RuntimeEvent) => void
}

function summarizeInput(input: unknown, projectCwd: string): string {
  let text: string
  try { text = JSON.stringify(input) } catch { text = '[unserializable input]' }
  text = text.split(projectCwd).join('.')
  if (text.length > 4_000) text = `${text.slice(0, 3_997)}...`
  return text
}

export class ClaudePermissionBroker {
  private readonly pending = new Map<string, PendingApproval>()
  private readonly observedToolCalls = new Set<string>()
  private currentTurnId: string | undefined
  private closed = false

  constructor(private readonly options: ClaudePermissionBrokerOptions) {
    if (!Number.isSafeInteger(options.workerGeneration) || options.workerGeneration < 0 || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
      throw new Error('Invalid Claude permission broker options')
    }
  }

  setTurn(turnId: string | undefined): void { this.currentTurnId = turnId }

  isReadOnly(toolName: string): boolean { return READ_ONLY_TOOLS.has(toolName) }

  async authorize(toolName: string, input: unknown): Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown }> {
    const callId = `${toolName}_${randomUUID().slice(0, 12)}`
    if (this.closed || !this.currentTurnId) return { behavior: 'deny' }
    if (this.observedToolCalls.has(callId)) return { behavior: 'deny' }
    this.observedToolCalls.add(callId)
    if (this.isReadOnly(toolName)) return { behavior: 'allow' }
    if (!this.options.enabled) return { behavior: 'deny' }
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
        kind: 'approval',
        prompt: `Allow ${toolName} once?\n${summarizeInput(input, this.options.projectCwd)}`,
        options: [
          { id: 'allow_once', label: 'Allow once' },
          { id: 'deny', label: 'Deny' },
        ],
      },
    })
    const result = await allowed
    return { behavior: result ? 'allow' : 'deny' }
  }

  respond(runtimeRequestId: string, turnId: string, workerGeneration: number, response: RemoteInteractionResponse): boolean {
    const pending = this.pending.get(runtimeRequestId)
    if (!pending || pending.turnId !== turnId || pending.workerGeneration !== workerGeneration || response.workerGeneration !== workerGeneration) return false
    this.pending.delete(runtimeRequestId)
    clearTimeout(pending.timer)
    pending.resolve(response.status === 'allowed' && (response.optionId === undefined || response.optionId === 'allow_once'))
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

  pendingCount(): number { return this.pending.size }
}
