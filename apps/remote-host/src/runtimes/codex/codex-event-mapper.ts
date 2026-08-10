import { createHash } from 'node:crypto'
import type { RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableItemId(turnId: string, kind: string, key: string): string {
  return `codex_${createHash('sha256').update(`${turnId}\0${kind}\0${key}`).digest('hex').slice(0, 32)}`
}

export interface CodexEventMapperOptions {
  turnId: string
  emit: (event: RuntimeEvent) => void
}

export class CodexEventMapper {
  private currentAssistantText = ''
  private currentThinkingText = ''
  private currentAssistantId = ''
  private currentThinkingId = ''
  private assistantSequence = 0
  private readonly items = new Map<string, RemoteSnapshotItem>()
  private currentTurnId: string | undefined
  private lastTurnState: string | undefined
  private capturedCompletion = false

  constructor(private readonly options: CodexEventMapperOptions) {
    this.currentTurnId = options.turnId
  }

  setTurnId(turnId: string): void {
    this.currentTurnId = turnId
    this.currentAssistantText = ''
    this.currentThinkingText = ''
    this.capturedCompletion = false
  }

  handleNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return
    const turnId = typeof params.turnId === 'string' ? params.turnId : this.currentTurnId ?? ''

    // Items: text
    if (method === 'items/text_start') {
      this.assistantSequence += 1
      this.currentAssistantId = stableItemId(turnId, 'assistant', String(this.assistantSequence))
      this.currentAssistantText = ''
      return
    }
    if (method === 'items/text_delta' && typeof params.delta === 'string') {
      this.options.emit({ type: 'assistant.delta', payload: { itemId: this.currentAssistantId, delta: params.delta } })
      return
    }
    if (method === 'items/text_end' && typeof params.text === 'string') {
      this.currentAssistantText = params.text
      return
    }

    // Items: thinking
    if (method === 'items/thinking_start') {
      this.currentThinkingId = stableItemId(turnId, 'thinking', String(this.assistantSequence))
      this.currentThinkingText = ''
      return
    }
    if (method === 'items/thinking_delta' && typeof params.delta === 'string') {
      this.options.emit({ type: 'thinking.delta', payload: { itemId: this.currentThinkingId, delta: params.delta } })
      return
    }
    if (method === 'items/thinking_end' && typeof params.text === 'string') {
      this.currentThinkingText = params.text
      return
    }

    // Items: tool
    if (method === 'items/tool_use_start' && typeof params.name === 'string') {
      const itemId = stableItemId(turnId, 'tool', String(params.itemId ?? method))
      this.options.emit({
        type: 'tool.started',
        payload: { itemId, name: params.name, state: 'started', input: params.input },
      })
      return
    }
    if (method === 'items/tool_use_update' && typeof params.name === 'string') {
      const itemId = stableItemId(turnId, 'tool', String(params.itemId ?? method))
      this.options.emit({
        type: 'tool.progress',
        payload: { itemId, name: params.name, state: 'running', input: params.input, output: params.output },
      })
      return
    }
    if (method === 'items/tool_use_end' && typeof params.name === 'string') {
      const itemId = stableItemId(turnId, 'tool', String(params.itemId ?? method))
      const state = params.isError === true ? 'failed' as const : 'completed' as const
      const item: RemoteSnapshotItem = {
        kind: 'tool', id: itemId, turnId, name: params.name, state,
        ...(params.output !== undefined ? { output: params.output } : {}),
        ...(params.isError === true ? { isError: true } : {}),
      }
      this.items.set(itemId, item)
      this.options.emit({
        type: 'tool.completed',
        payload: { itemId, name: item.name, state: item.state, output: item.output, isError: item.isError },
      })
      return
    }

    // Items: completed (roll-up of all assistant items for a message)
    if (method === 'items/assistant_completed') {
      this.capturedCompletion = true
      if (this.currentAssistantText) {
        const item: RemoteSnapshotItem = { kind: 'assistant', id: this.currentAssistantId, turnId, text: this.currentAssistantText }
        this.items.set(this.currentAssistantId, item)
        this.options.emit({ type: 'assistant.completed', payload: { itemId: item.id, text: item.text } })
      }
      if (this.currentThinkingText) {
        const item: RemoteSnapshotItem = { kind: 'thinking', id: this.currentThinkingId, turnId, text: this.currentThinkingText }
        this.items.set(this.currentThinkingId, item)
        this.options.emit({ type: 'thinking.completed', payload: { itemId: item.id, text: item.text } })
      }
      return
    }

    // Turns
    if (method === 'turns/started' && typeof params.turnId === 'string') {
      this.currentTurnId = params.turnId
      return
    }
    if (method === 'turns/completed' || method === 'turns/failed' || method === 'turns/interrupted') {
      this.lastTurnState = method.replace('turns/', '')
      return
    }

    // Usage
    if (method === 'items/usage' && isRecord(params)) {
      const inputTokens = Number(params.inputTokens ?? 0)
      const outputTokens = Number(params.outputTokens ?? 0)
      if (Number.isFinite(inputTokens) && Number.isFinite(outputTokens)) {
        this.options.emit({ type: 'usage.updated', payload: { inputTokens, outputTokens } })
      }
      return
    }

    // Diagnostics
    if (method === 'notifications/diagnostic' && isRecord(params)) {
      this.options.emit({
        type: 'diagnostic',
        payload: {
          severity: (params.severity as 'info' | 'warning' | 'error') ?? 'info',
          code: String(params.code ?? 'codex_diagnostic'),
          message: String(params.message ?? ''),
        },
      })
      return
    }
  }

  /** Handle requestUserInput notification — returned so the approval broker can process it. */
  extractUserInputRequest(method: string, params: unknown): {
    runtimeRequestId: string
    prompt: string
    options: Array<{ id: string; label: string }>
    workerGeneration: number
  } | undefined {
    if (method !== 'notifications/requestUserInput' || !isRecord(params)) return undefined
    if (typeof params.requestId !== 'string') return undefined
    if (typeof params.prompt !== 'string') return undefined
    const opts = Array.isArray(params.options) ? params.options.filter(
      (o: unknown) => isRecord(o) && typeof o.id === 'string' && typeof o.label === 'string',
    ).map((o: Record<string, unknown>) => ({ id: String(o.id), label: String(o.label) })) : []
    return {
      runtimeRequestId: params.requestId,
      prompt: params.prompt,
      options: opts,
      workerGeneration: typeof params.workerGeneration === 'number' ? params.workerGeneration : 0,
    }
  }

  /** Rebuild snapshot items from thread history. */
  rebuildFromHistory(history: unknown[]): RemoteSnapshotItem[] {
    const snapshotItems: RemoteSnapshotItem[] = []

    let currentTurn: { turnId?: string; textBuffer: string; thinkingBuffer: string; assistantSeq: number } = {
      turnId: undefined, textBuffer: '', thinkingBuffer: '', assistantSeq: 0,
    }

    for (const entry of history) {
      if (!isRecord(entry)) continue

      if (entry.type === 'turn' && typeof entry.turnId === 'string') {
        // Flush any pending
        if (currentTurn.turnId && currentTurn.textBuffer) {
          snapshotItems.push({ kind: 'assistant', id: stableItemId(currentTurn.turnId, 'assistant', String(currentTurn.assistantSeq)), turnId: currentTurn.turnId, text: currentTurn.textBuffer })
        }
        currentTurn = { turnId: entry.turnId, textBuffer: '', thinkingBuffer: '', assistantSeq: 0 }
        if (typeof entry.text === 'string') {
          snapshotItems.push({ kind: 'user', id: stableItemId(entry.turnId, 'user', 'input'), turnId: entry.turnId, text: entry.text })
        }
        continue
      }

      if (entry.type === 'assistant_completed' && currentTurn.turnId) {
        currentTurn.assistantSeq += 1
        if (typeof entry.text === 'string' && entry.text) {
          currentTurn.textBuffer = entry.text
          snapshotItems.push({ kind: 'assistant', id: stableItemId(currentTurn.turnId, 'assistant', String(currentTurn.assistantSeq)), turnId: currentTurn.turnId, text: entry.text })
        }
        if (typeof entry.thinking === 'string' && entry.thinking) {
          snapshotItems.push({ kind: 'thinking', id: stableItemId(currentTurn.turnId, 'thinking', String(currentTurn.assistantSeq)), turnId: currentTurn.turnId, text: entry.thinking })
        }
        continue
      }

      if (entry.type === 'tool_use_end' && typeof entry.name === 'string' && currentTurn.turnId) {
        const itemId = stableItemId(currentTurn.turnId, 'tool', String(entry.id ?? ''))
        snapshotItems.push({
          kind: 'tool', id: itemId, turnId: currentTurn.turnId, name: entry.name,
          state: entry.isError === true ? 'failed' : 'completed',
          ...(entry.output !== undefined ? { output: entry.output } : {}),
          ...(entry.isError === true ? { isError: true } : {}),
        })
        continue
      }
    }

    // Flush remaining
    if (currentTurn.turnId && currentTurn.textBuffer) {
      snapshotItems.push({ kind: 'assistant', id: stableItemId(currentTurn.turnId, 'assistant', String(currentTurn.assistantSeq)), turnId: currentTurn.turnId, text: currentTurn.textBuffer })
    }

    return snapshotItems
  }

  snapshot(): RemoteSnapshotItem[] {
    return [...this.items.values()].map((item) => ({ ...item }))
  }

  wasInterrupted(): boolean {
    return this.lastTurnState === 'interrupted'
  }

  failed(): boolean {
    return this.lastTurnState === 'failed'
  }

  reset(): void {
    this.items.clear()
    this.currentAssistantText = ''
    this.currentThinkingText = ''
    this.currentAssistantId = ''
    this.currentThinkingId = ''
    this.lastTurnState = undefined
    this.capturedCompletion = false
  }
}
