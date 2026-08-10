import { createHash } from 'node:crypto'
import type { RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { redactForLog } from '../../security/redaction.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableItemId(turnId: string, kind: string, key: string): string {
  return `pi_${createHash('sha256').update(`${turnId}\0${kind}\0${key}`).digest('hex').slice(0, 32)}`
}

function bounded(value: unknown): unknown {
  const redacted = redactForLog(value)
  let serialized: string
  try { serialized = JSON.stringify(redacted) } catch { return '[unserializable]' }
  if (serialized.length <= 64_000) return redacted
  return `${serialized.slice(0, 63_980)}...[truncated]`
}

function assistantParts(message: Record<string, unknown>): { text: string; thinking: string } {
  if (!Array.isArray(message.content)) return { text: '', thinking: '' }
  const text: string[] = []
  const thinking: string[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text)
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.redacted !== true) thinking.push(block.thinking)
  }
  return { text: text.join(''), thinking: thinking.join('') }
}

function textFromToolResult(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.content)) return bounded(result)
  return bounded(result.content.map((block) => isRecord(block) && block.type === 'text' ? block.text : block))
}

export interface PiEventMapperOptions {
  hostSessionId: string
  turnId: string
  emit: (event: RuntimeEvent) => void
  bind: (nativeEntryId: string, items: RemoteSnapshotItem[]) => Promise<void>
}

export class PiEventMapper {
  private assistantSequence = 0
  private currentAssistantSequence = 0
  private readonly stableItems = new Map<string, RemoteSnapshotItem>()
  private readonly pendingAssistantBindings: Array<{ message: Record<string, unknown>; items: RemoteSnapshotItem[] }> = []
  private readonly completedTools = new Map<string, RemoteSnapshotItem>()
  private readonly boundNativeEntries = new Set<string>()
  private bindingTail = Promise.resolve()
  private lastStopReason: string | undefined

  constructor(private readonly options: PiEventMapperOptions) {}

  private assistantId(kind: 'assistant' | 'thinking'): string {
    return stableItemId(this.options.turnId, kind, String(this.currentAssistantSequence))
  }

  private toolId(toolCallId: string): string { return stableItemId(this.options.turnId, 'tool', toolCallId) }

  handle(rawEvent: unknown): void {
    if (!isRecord(rawEvent) || typeof rawEvent.type !== 'string') return
    const event = rawEvent
    if (event.type === 'message_start' && isRecord(event.message) && event.message.role === 'assistant') {
      this.assistantSequence += 1
      this.currentAssistantSequence = this.assistantSequence
      return
    }
    if (event.type === 'message_update' && isRecord(event.assistantMessageEvent)) {
      const update = event.assistantMessageEvent
      if (update.type === 'text_delta' && typeof update.delta === 'string') this.options.emit({ type: 'assistant.delta', payload: { itemId: this.assistantId('assistant'), delta: update.delta } })
      if (update.type === 'thinking_delta' && typeof update.delta === 'string') this.options.emit({ type: 'thinking.delta', payload: { itemId: this.assistantId('thinking'), delta: update.delta } })
      return
    }
    if (event.type === 'message_end' && isRecord(event.message) && event.message.role === 'assistant') {
      const message = event.message
      const parts = assistantParts(message)
      const items: RemoteSnapshotItem[] = []
      if (parts.thinking) {
        const item: RemoteSnapshotItem = { kind: 'thinking', id: this.assistantId('thinking'), turnId: this.options.turnId, text: parts.thinking }
        this.stableItems.set(item.id, item); items.push(item)
        this.options.emit({ type: 'thinking.completed', payload: { itemId: item.id, text: item.text } })
      }
      if (parts.text) {
        const item: RemoteSnapshotItem = { kind: 'assistant', id: this.assistantId('assistant'), turnId: this.options.turnId, text: parts.text }
        this.stableItems.set(item.id, item); items.push(item)
        this.options.emit({ type: 'assistant.completed', payload: { itemId: item.id, text: item.text } })
      }
      this.pendingAssistantBindings.push({ message, items })
      if (typeof message.stopReason === 'string') this.lastStopReason = message.stopReason
      if (isRecord(message.usage)) {
        const inputTokens = Number(message.usage.input ?? 0) + Number(message.usage.cacheRead ?? 0) + Number(message.usage.cacheWrite ?? 0)
        const outputTokens = Number(message.usage.output ?? 0)
        const costUsd = isRecord(message.usage.cost) && Number.isFinite(message.usage.cost.total) ? Number(message.usage.cost.total) : undefined
        if (Number.isFinite(inputTokens) && Number.isFinite(outputTokens)) this.options.emit({ type: 'usage.updated', payload: { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) } })
      }
      return
    }
    if (event.type === 'tool_execution_start' && typeof event.toolCallId === 'string' && typeof event.toolName === 'string') {
      this.options.emit({ type: 'tool.started', payload: { itemId: this.toolId(event.toolCallId), name: event.toolName, state: 'started', input: bounded(event.args) } })
      return
    }
    if (event.type === 'tool_execution_update' && typeof event.toolCallId === 'string' && typeof event.toolName === 'string') {
      this.options.emit({ type: 'tool.progress', payload: { itemId: this.toolId(event.toolCallId), name: event.toolName, state: 'running', input: bounded(event.args), output: bounded(event.partialResult) } })
      return
    }
    if (event.type === 'tool_execution_end' && typeof event.toolCallId === 'string' && typeof event.toolName === 'string') {
      const item: RemoteSnapshotItem = {
        kind: 'tool', id: this.toolId(event.toolCallId), turnId: this.options.turnId, name: event.toolName,
        state: event.isError === true ? 'failed' : 'completed', output: textFromToolResult(event.result), isError: event.isError === true,
      }
      this.stableItems.set(item.id, item)
      this.completedTools.set(event.toolCallId, item)
      this.options.emit({ type: 'tool.completed', payload: { itemId: item.id, name: item.name, state: item.state, output: item.output, isError: item.isError } })
      return
    }
    if (event.type === 'entry_appended' && isRecord(event.entry)) {
      this.bindPersistedEntry(event.entry)
      return
    }
    if (event.type === 'compaction_start') this.options.emit({ type: 'diagnostic', payload: { severity: 'info', code: 'pi_compaction_started', message: 'Pi context compaction started' } })
    else if (event.type === 'compaction_end') this.options.emit({ type: 'diagnostic', payload: { severity: event.aborted === true ? 'warning' : 'info', code: event.aborted === true ? 'pi_compaction_aborted' : 'pi_compaction_completed', message: event.aborted === true ? 'Pi context compaction was aborted' : 'Pi context compaction completed' } })
    else if (event.type === 'auto_retry_attempt_start') this.options.emit({ type: 'diagnostic', payload: { severity: 'warning', code: 'pi_retry_attempt', message: `Pi model retry attempt ${Number(event.totalAttempt ?? event.attempt ?? 0)}` } })
    else if (event.type === 'auto_retry_end' && event.outcome !== 'succeeded') this.options.emit({ type: 'diagnostic', payload: { severity: 'warning', code: 'pi_retry_ended', message: `Pi model retry ended: ${String(event.outcome ?? 'unknown')}` } })
  }

  private bindPersistedEntry(entry: Record<string, unknown>): void {
    if (entry.type !== 'message' || typeof entry.id !== 'string' || this.boundNativeEntries.has(entry.id) || !isRecord(entry.message)) return
    let items: RemoteSnapshotItem[] | undefined
    if (entry.message.role === 'assistant') {
      const index = this.pendingAssistantBindings.findIndex((pending) => pending.message === entry.message)
      if (index >= 0) items = this.pendingAssistantBindings.splice(index, 1)[0]!.items
    } else if (entry.message.role === 'toolResult' && typeof entry.message.toolCallId === 'string') {
      const item = this.completedTools.get(entry.message.toolCallId)
      if (item) { items = [item]; this.completedTools.delete(entry.message.toolCallId) }
    }
    if (items && items.length > 0) {
      this.boundNativeEntries.add(entry.id)
      this.bindingTail = this.bindingTail.then(() => this.options.bind(entry.id as string, items!))
    }
  }

  bindPersistedEntries(entries: unknown[]): void {
    for (const entry of entries) if (isRecord(entry)) this.bindPersistedEntry(entry)
  }

  async flushBindings(): Promise<void> { await this.bindingTail }
  snapshot(): RemoteSnapshotItem[] { return [...this.stableItems.values()].map((item) => ({ ...item })) }
  wasInterrupted(): boolean { return this.lastStopReason === 'aborted' }
  failed(): boolean { return this.lastStopReason === 'error' }
}
