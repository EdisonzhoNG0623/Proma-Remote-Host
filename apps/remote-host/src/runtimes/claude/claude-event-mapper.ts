import { createHash } from 'node:crypto'
import type { RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { RuntimeEvent } from '../../sessions/session-coordinator.js'
import { redactForLog } from '../../security/redaction.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableItemId(turnId: string, kind: string, key: string): string {
  return `claude_${createHash('sha256').update(`${turnId}\0${kind}\0${key}`).digest('hex').slice(0, 32)}`
}

function bounded(value: unknown): unknown {
  const redacted = redactForLog(value)
  let serialized: string
  try { serialized = JSON.stringify(redacted) } catch { return '[unserializable]' }
  if (serialized.length <= 64_000) return redacted
  return `${serialized.slice(0, 63_980)}...[truncated]`
}

function extractText(content: unknown[]): { text: string; thinking: string } {
  const text: string[] = []
  const thinking: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text)
    if (block.type === 'thinking' && typeof block.thinking === 'string') thinking.push(block.thinking)
  }
  return { text: text.join(''), thinking: thinking.join('') }
}

function extractToolResult(content: unknown[]): unknown {
  const texts = content
    .filter((block) => isRecord(block) && block.type === 'text')
    .map((block) => (block as Record<string, unknown>).text)
  if (texts.length === 1 && typeof texts[0] === 'string' && texts[0].length <= 64_000) return texts[0]
  return bounded(content)
}

export interface ClaudeEventMapperOptions {
  hostSessionId: string
  turnId: string
  emit: (event: RuntimeEvent) => void
  bind: (nativeEntryId: string, items: RemoteSnapshotItem[]) => Promise<void>
}

export class ClaudeEventMapper {
  private messageSequence = 0
  private readonly stableItems = new Map<string, RemoteSnapshotItem>()
  private readonly toolUses = new Map<string, { name: string; input: unknown }>()
  private readonly completedTools = new Map<string, RemoteSnapshotItem>()
  private readonly boundNativeEntries = new Set<string>()
  private bindingTail = Promise.resolve()
  private lastStopReason: string | undefined

  constructor(private readonly options: ClaudeEventMapperOptions) {}

  private assistantId(kind: 'assistant' | 'thinking'): string {
    return stableItemId(this.options.turnId, kind, String(this.messageSequence))
  }

  private toolId(toolUseId: string): string {
    return stableItemId(this.options.turnId, 'tool', toolUseId)
  }

  handle(rawEvent: unknown): void {
    if (!isRecord(rawEvent) || typeof rawEvent.type !== 'string') return
    const event = rawEvent

    // Claude Agent SDK yields complete assistant messages
    if (event.type === 'assistant' && isRecord(event.message)) {
      this.messageSequence += 1
      const message = event.message
      const content = Array.isArray(message.content) ? message.content : []
      const parts = extractText(content)

      if (parts.thinking) {
        const item: RemoteSnapshotItem = {
          kind: 'thinking', id: this.assistantId('thinking'), turnId: this.options.turnId, text: parts.thinking,
        }
        this.stableItems.set(item.id, item)
        this.options.emit({ type: 'thinking.completed', payload: { itemId: item.id, text: item.text } })
      }
      if (parts.text) {
        const item: RemoteSnapshotItem = {
          kind: 'assistant', id: this.assistantId('assistant'), turnId: this.options.turnId, text: parts.text,
        }
        this.stableItems.set(item.id, item)
        this.options.emit({ type: 'assistant.completed', payload: { itemId: item.id, text: item.text } })
      }

      // Process tool_use blocks in the assistant message
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_use' || typeof block.id !== 'string') continue
        const toolUseId = block.id
        const toolName = typeof block.name === 'string' ? block.name : 'unknown'
        const input = 'input' in block ? bounded(block.input) : undefined
        this.toolUses.set(toolUseId, { name: toolName, input })
        this.options.emit({
          type: 'tool.started',
          payload: { itemId: this.toolId(toolUseId), name: toolName, state: 'started', input },
        })

        // If the tool_use is already completed by this message, emit tool.completed
        if (block.state === 'completed' || block.state === 'failed') {
          const result = 'result' in block ? extractToolResult(Array.isArray(block.result) ? block.result : [block.result]) : undefined
          const isError = block.state === 'failed'
          const item: RemoteSnapshotItem = {
            kind: 'tool', id: this.toolId(toolUseId), turnId: this.options.turnId,
            name: toolName, state: isError ? 'failed' : 'completed',
            output: result, isError,
          }
          this.stableItems.set(item.id, item)
          this.completedTools.set(toolUseId, item)
          this.options.emit({
            type: 'tool.completed',
            payload: { itemId: item.id, name: item.name, state: item.state, output: item.output, isError: item.isError },
          })
        }
      }
      return
    }

    // Claude Agent SDK user message = tool result
    if (event.type === 'user' && isRecord(event.message)) {
      const message = event.message
      const content = Array.isArray(message.content) ? message.content : []
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
        const toolUseId = block.tool_use_id
        const tool = this.toolUses.get(toolUseId)
        const toolName = tool?.name ?? 'unknown'
        const isError = block.is_error === true
        const output = 'content' in block ? extractToolResult(Array.isArray(block.content) ? block.content : [block.content]) : undefined
        const item: RemoteSnapshotItem = {
          kind: 'tool', id: this.toolId(toolUseId), turnId: this.options.turnId,
          name: toolName, state: isError ? 'failed' : 'completed', output, isError,
        }
        this.stableItems.set(item.id, item)
        this.completedTools.set(toolUseId, item)
        this.options.emit({
          type: 'tool.completed',
          payload: { itemId: item.id, name: item.name, state: item.state, output: item.output, isError: item.isError },
        })
      }
      return
    }

    // Claude Agent SDK result message
    if (event.type === 'result') {
      if (typeof event.subtype === 'string') this.lastStopReason = event.subtype
      if (isRecord(event.usage)) {
        const inputTokens = Number(event.usage.input_tokens ?? 0)
        const outputTokens = Number(event.usage.output_tokens ?? 0)
        if (Number.isFinite(inputTokens) && Number.isFinite(outputTokens)) {
          this.options.emit({ type: 'usage.updated', payload: { inputTokens, outputTokens } })
        }
      }
      return
    }

    // System / diagnostic events
    if (event.type === 'system' && isRecord(event.subtype)) {
      const subtype = String(event.subtype)
      if (subtype === 'init') return
      this.options.emit({ type: 'diagnostic', payload: { severity: 'info', code: `claude_${subtype}`, message: `Claude system: ${subtype}` } })
      return
    }

    // Stream events from the SDK
    if (event.type === 'stream_event' && isRecord(event.event)) {
      const raw = event.event
      if (raw.type === 'content_block_delta' && isRecord(raw.delta) && typeof raw.delta.text === 'string') {
        const deltaType = typeof raw.delta.type === 'string' ? raw.delta.type : 'text_delta'
        const isThinking = deltaType === 'thinking_delta'
        this.options.emit({
          type: isThinking ? 'thinking.delta' : 'assistant.delta',
          payload: { itemId: this.assistantId(isThinking ? 'thinking' : 'assistant'), delta: raw.delta.text },
        })
      }
      return
    }
  }

  snapshot(): RemoteSnapshotItem[] {
    return [...this.stableItems.values()].map((item) => ({ ...item }))
  }

  wasInterrupted(): boolean {
    return this.lastStopReason === 'interrupted' || this.lastStopReason === 'max_turns'
  }

  failed(): boolean {
    return this.lastStopReason === 'error' || this.lastStopReason === 'error_during_execution'
  }
}
