import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { RemoteInteractionResponse, RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { PinnedAttachment } from '../../attachments/blob-store.js'
import type { RuntimeEvent, RuntimeTurnResult } from '../../sessions/session-coordinator.js'
import { ClaudeEventMapper } from './claude-event-mapper.js'
import { ClaudePermissionBroker } from './claude-permission-broker.js'

const MAX_TEXT_ATTACHMENT_BYTES = 5 * 1024 * 1024
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Minimal interface wrapping the Claude Agent SDK query function.
 * In production this delegates to @anthropic-ai/claude-agent-sdk.
 */
export interface ClaudeSDKQuery {
  (params: {
    prompt: string
    options?: {
      canUseTool?: (toolName: string, input: unknown) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown }>
      maxTurns?: number
      permissionMode?: string
      model?: string
    }
  }): AsyncGenerator<Record<string, unknown>>
}

/**
 * Minimal wrapper adapting the Claude Agent SDK into the worker's lifecycle.
 */
export interface ClaudeAgentSessionLike {
  sendMessage(prompt: string): AsyncGenerator<Record<string, unknown>>
  abort(): Promise<void>
  dispose(): void
}

class BufferedAgentSession implements ClaudeAgentSessionLike {
  private activeGenerator: AsyncGenerator<Record<string, unknown>> | undefined
  private abortController: AbortController | undefined
  private disposed = false

  constructor(
    private readonly query: ClaudeSDKQuery,
    private readonly canUseTool: (toolName: string, input: unknown) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown }>,
  ) {}

  async *sendMessage(prompt: string): AsyncGenerator<Record<string, unknown>> {
    if (this.disposed) throw new Error('Claude session is disposed')
    this.abortController = new AbortController()
    const signal = this.abortController.signal
    this.activeGenerator = this.query({
      prompt,
      options: {
        canUseTool: this.canUseTool,
        permissionMode: 'default',
      },
    })
    try {
      while (true) {
        if (signal.aborted) break
        const next = this.activeGenerator.next()
        const aborted = new Promise<{ done: true; value: undefined }>((resolve) => {
          signal.addEventListener('abort', () => resolve({ done: true, value: undefined }), { once: true })
        })
        const result = await Promise.race([next, aborted])
        if (signal.aborted || result.done) break
        yield result.value
      }
    } finally {
      if (!signal.aborted) {
        try { await this.activeGenerator?.return(undefined) } catch { /* ignore */ }
      }
      this.activeGenerator = undefined
      this.abortController = undefined
    }
  }

  async abort(): Promise<void> {
    this.abortController?.abort()
    // Don't await .return() on activeGenerator — the AbortController already
    // breaks the Promise.race in sendMessage. The generator cleanup happens
    // naturally when sendMessage exits its loop.
  }

  dispose(): void {
    this.disposed = true
    this.abortController?.abort()
    this.activeGenerator = undefined
  }
}

export type ClaudeAgentSessionFactory = (
  query: ClaudeSDKQuery,
  canUseTool: (toolName: string, input: unknown) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown }>,
) => ClaudeAgentSessionLike

export function createDefaultClaudeSession(
  query: ClaudeSDKQuery,
  canUseTool: (toolName: string, input: unknown) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown }>,
): ClaudeAgentSessionLike {
  return new BufferedAgentSession(query, canUseTool)
}

export interface ClaudeWorkerRuntimeOptions {
  hostSessionId: string
  workerGeneration: number
  projectCwd: string
  permissionBrokerEnabled: boolean
  query: ClaudeSDKQuery
  createSession?: ClaudeAgentSessionFactory
  emit: (turnId: string, event: RuntimeEvent) => void
}

export class ClaudeWorkerRuntime {
  private session: ClaudeAgentSessionLike | undefined
  private broker: ClaudePermissionBroker
  private activeTurnId: string | undefined
  private stableItems: RemoteSnapshotItem[] = []
  private interrupted = new Set<string>()

  constructor(private readonly options: ClaudeWorkerRuntimeOptions) {
    this.broker = new ClaudePermissionBroker({
      hostSessionId: options.hostSessionId,
      workerGeneration: options.workerGeneration,
      enabled: options.permissionBrokerEnabled,
      timeoutMs: 5 * 60_000,
      projectCwd: options.projectCwd,
      emit: options.emit,
    })
  }

  private ensureSession(): ClaudeAgentSessionLike {
    if (!this.session) {
      this.session = (this.options.createSession ?? createDefaultClaudeSession)(
        this.options.query,
        async (toolName, input) => this.broker.authorize(toolName, input),
      )
    }
    return this.session
  }

  async create(): Promise<{ nativeSessionRef: string; workerGeneration: number }> {
    const ref = `claude_${this.options.hostSessionId}_${randomUUID().slice(0, 12)}`
    return { nativeSessionRef: ref, workerGeneration: this.options.workerGeneration }
  }

  async resume(_nativeSessionRef: string): Promise<{ nativeSessionRef: string; workerGeneration: number }> {
    // Claude SDK sessions are recreated per turn; resume just validates
    return { nativeSessionRef: _nativeSessionRef, workerGeneration: this.options.workerGeneration }
  }

  private async buildPrompt(text: string, attachments: PinnedAttachment[]): Promise<string> {
    if (attachments.length === 0) return text
    const parts: string[] = [text]
    for (const attachment of attachments) {
      const bytes = await readFile(attachment.path)
      if (bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) {
        throw new Error('Pinned attachment content changed')
      }
      if (attachment.kind === 'image') {
        if (!IMAGE_MIME.has(attachment.mimeType)) throw new Error('Claude image input is unavailable')
        parts.push(`\n[Image: ${attachment.name}]`)
      } else {
        if (bytes.length > MAX_TEXT_ATTACHMENT_BYTES) throw new Error('Claude text attachment exceeds limit')
        let decoded: string
        try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('Claude ordinary files must be strict UTF-8 text') }
        parts.push(`\n\n[Attached file ${JSON.stringify(attachment.name)}]\n${decoded}\n[End attached file]`)
      }
    }
    return parts.join('\n')
  }

  async submitTurn(turnId: string, text: string, attachments: PinnedAttachment[]): Promise<RuntimeTurnResult> {
    const session = this.ensureSession()
    if (this.activeTurnId) throw new Error('Claude worker already has an active turn')
    this.activeTurnId = turnId
    this.broker.setTurn(turnId)

    let prompt: string
    try {
      prompt = await this.buildPrompt(text, attachments)
    } catch {
      const wasInterrupted = this.interrupted.delete(turnId)
      this.broker.denyTurn(turnId)
      this.activeTurnId = undefined
      return wasInterrupted ? { state: 'interrupted' } : { state: 'failed', error: { code: 'claude_attachment_failed', message: 'Claude attachment validation failed', retryable: false } }
    }

    const mapper = new ClaudeEventMapper({
      hostSessionId: this.options.hostSessionId,
      turnId,
      emit: (event) => this.options.emit(turnId, event),
      bind: async () => undefined,
    })

    try {
      for await (const message of session.sendMessage(prompt)) {
        mapper.handle(message)
      }
      this.stableItems = [...this.stableItems, ...mapper.snapshot()]
      if (this.interrupted.has(turnId) || mapper.wasInterrupted()) return { state: 'interrupted' }
      if (mapper.failed()) return { state: 'failed', error: { code: 'claude_model_failed', message: 'Claude model turn failed', retryable: false } }
      return { state: 'completed' }
    } catch (error) {
      if (this.interrupted.has(turnId)) return { state: 'interrupted' }
      throw error
    } finally {
      this.broker.denyTurn(turnId)
      this.activeTurnId = undefined
      this.interrupted.delete(turnId)
    }
  }

  async interrupt(turnId: string): Promise<void> {
    if (!this.session || this.activeTurnId !== turnId) return
    this.interrupted.add(turnId)
    this.broker.denyTurn(turnId)
    await this.session.abort()
  }

  respondInteraction(turnId: string, runtimeRequestId: string, workerGeneration: number, response: RemoteInteractionResponse): void {
    if (!this.broker.respond(runtimeRequestId, turnId, workerGeneration, response)) {
      throw new Error('Claude interaction response is stale')
    }
  }

  async snapshot(): Promise<RemoteSnapshotItem[]> {
    return [...this.stableItems]
  }

  async dispose(): Promise<void> {
    if (this.activeTurnId) await this.interrupt(this.activeTurnId)
    this.broker.close()
    this.session?.dispose()
    this.session = undefined
  }
}
