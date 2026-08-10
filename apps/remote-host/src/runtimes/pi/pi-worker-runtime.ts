import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Api, ImageContent, TextContent } from '@earendil-works/pi-ai'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type InlineExtension,
} from '@earendil-works/pi-coding-agent'
import type { RemoteInteractionResponse, RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { PinnedAttachment } from '../../attachments/blob-store.js'
import type { RuntimeEvent, RuntimeTurnResult } from '../../sessions/session-coordinator.js'
import { PiEventMapper } from './pi-event-mapper.js'
import type { PiWorkerModelProfile } from './pi-model-proxy.js'
import { PiPermissionBroker } from './pi-permission-broker.js'
import { PiSessionFiles, type PiSessionManagerLike } from './pi-session-files.js'

const MAX_TEXT_ATTACHMENT_BYTES = 5 * 1024 * 1024
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp'])

export interface PiAgentSessionLike {
  subscribe(listener: (event: unknown) => void): () => void
  sendUserMessage(content: string | (TextContent | ImageContent)[]): Promise<void>
  abortCompaction(): void
  abortBranchSummary(): void
  abortRetry(): void
  abortBash(): void
  abort(): Promise<void>
  dispose(): void
}

export interface PiAgentSessionFactoryInput {
  projectCwd: string
  agentDir: string
  manager: PiSessionManagerLike
  modelProfile: PiWorkerModelProfile
  permissionBroker: PiPermissionBroker
  projectInstructions?: string
  sideEffectToolsEnabled: boolean
}

export type PiAgentSessionFactory = (input: PiAgentSessionFactoryInput) => Promise<PiAgentSessionLike>

export async function createProductionPiAgentSession(input: PiAgentSessionFactoryInput): Promise<PiAgentSessionLike> {
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false })
  modelRuntime.registerProvider(input.modelProfile.providerId, {
    name: 'Proma credential proxy', baseUrl: input.modelProfile.proxyBaseUrl, apiKey: undefined,
    api: input.modelProfile.api as Api, authHeader: true,
    models: [{
      id: input.modelProfile.modelId, name: input.modelProfile.model.name,
      reasoning: input.modelProfile.model.reasoning, input: input.modelProfile.model.input,
      contextWindow: input.modelProfile.model.contextWindow, maxTokens: input.modelProfile.model.maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
  })
  await modelRuntime.setRuntimeApiKey(input.modelProfile.providerId, input.modelProfile.proxyToken)
  const model = modelRuntime.getModel(input.modelProfile.providerId, input.modelProfile.modelId)
  if (!model) throw new Error('Pi proxy model is unavailable')
  const permissionExtension: InlineExtension = {
    name: 'proma-permission-broker', hidden: true,
    factory: (pi) => {
      pi.on('tool_call', async (event) => {
        const allowed = await input.permissionBroker.authorize(event.toolCallId, event.toolName, event.input)
        return allowed ? undefined : { block: true, reason: 'Tool execution was denied by the Proma permission broker' }
      })
    },
  }
  const settingsManager = SettingsManager.inMemory()
  settingsManager.setProjectTrusted(false)
  const resourceLoader = new DefaultResourceLoader({
    cwd: input.projectCwd, agentDir: input.agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [permissionExtension],
    appendSystemPrompt: input.projectInstructions ? [input.projectInstructions] : [],
    agentsFilesOverride: () => ({ agentsFiles: [] }),
  })
  await resourceLoader.reload()
  const result = await createAgentSession({
    cwd: input.projectCwd, agentDir: input.agentDir, modelRuntime, model,
    sessionManager: input.manager as SessionManager, settingsManager, resourceLoader,
    ...(input.sideEffectToolsEnabled ? { tools: ['read', 'bash', 'edit', 'write'] } : { noTools: 'all' as const }),
  })
  return result.session as AgentSession
}

export interface PiWorkerRuntimeOptions {
  hostSessionId: string
  workerGeneration: number
  projectCwd: string
  projectInstructions?: string
  modelProfile: PiWorkerModelProfile
  permissionBrokerEnabled: boolean
  sideEffectToolsEnabled: boolean
  sessionFiles: PiSessionFiles
  createAgentSession?: PiAgentSessionFactory
  emit: (turnId: string, event: RuntimeEvent) => void
}

export class PiWorkerRuntime {
  private session: PiAgentSessionLike | undefined
  private manager: PiSessionManagerLike | undefined
  private broker: PiPermissionBroker
  private activeTurnId: string | undefined
  private stableItems: RemoteSnapshotItem[] = []
  private interrupted = new Set<string>()

  constructor(private readonly options: PiWorkerRuntimeOptions) {
    this.broker = new PiPermissionBroker({
      hostSessionId: options.hostSessionId, workerGeneration: options.workerGeneration,
      enabled: options.permissionBrokerEnabled && options.sideEffectToolsEnabled,
      timeoutMs: 5 * 60_000, projectCwd: options.projectCwd, emit: options.emit,
    })
  }

  private async initialize(manager: PiSessionManagerLike): Promise<void> {
    if (this.session) throw new Error('Pi worker session already initialized')
    this.manager = manager
    this.session = await (this.options.createAgentSession ?? createProductionPiAgentSession)({
      projectCwd: this.options.projectCwd, agentDir: dirname(manager.getSessionFile()), manager,
      modelProfile: this.options.modelProfile, permissionBroker: this.broker,
      projectInstructions: this.options.projectInstructions,
      sideEffectToolsEnabled: this.options.sideEffectToolsEnabled,
    })
  }

  async create(): Promise<{ nativeSessionRef: string; workerGeneration: number }> {
    const manager = await this.options.sessionFiles.create(this.options.hostSessionId, this.options.projectCwd)
    await this.initialize(manager)
    return { nativeSessionRef: manager.getSessionFile(), workerGeneration: this.options.workerGeneration }
  }

  async resume(nativeSessionRef: string): Promise<{ nativeSessionRef: string; workerGeneration: number }> {
    const manager = await this.options.sessionFiles.resume(this.options.hostSessionId, this.options.projectCwd, nativeSessionRef)
    await this.initialize(manager)
    return { nativeSessionRef: manager.getSessionFile(), workerGeneration: this.options.workerGeneration }
  }

  private async userContent(text: string, attachments: PinnedAttachment[]): Promise<string | (TextContent | ImageContent)[]> {
    const content: (TextContent | ImageContent)[] = [{ type: 'text', text }]
    for (const attachment of attachments) {
      const bytes = await readFile(attachment.path)
      if (bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== attachment.sha256) throw new Error('Pinned attachment content changed')
      if (attachment.kind === 'image') {
        if (!this.options.modelProfile.model.input.includes('image') || !IMAGE_MIME.has(attachment.mimeType)) throw new Error('Pi image input is unavailable')
        content.push({ type: 'image', data: bytes.toString('base64'), mimeType: attachment.mimeType })
      } else {
        if (bytes.length > MAX_TEXT_ATTACHMENT_BYTES) throw new Error('Pi text attachment exceeds limit')
        let decoded: string
        try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('Pi ordinary files must be strict UTF-8 text') }
        content.push({ type: 'text', text: `\n\n[Attached remote file ${JSON.stringify(attachment.name)}]\n${decoded}\n[End attached remote file]` })
      }
    }
    return attachments.length === 0 ? text : content
  }

  async submitTurn(turnId: string, text: string, attachments: PinnedAttachment[]): Promise<RuntimeTurnResult> {
    if (!this.session) throw new Error('Pi worker session is not initialized')
    if (this.activeTurnId) throw new Error('Pi worker already has an active turn')
    this.activeTurnId = turnId
    this.broker.setTurn(turnId)
    let content: string | (TextContent | ImageContent)[]
    try { content = await this.userContent(text, attachments) }
    catch {
      const wasInterrupted = this.interrupted.delete(turnId)
      this.broker.denyTurn(turnId)
      this.activeTurnId = undefined
      return wasInterrupted ? { state: 'interrupted' } : { state: 'failed', error: { code: 'pi_attachment_failed', message: 'Pi attachment validation failed', retryable: false } }
    }
    const mapper = new PiEventMapper({
      hostSessionId: this.options.hostSessionId, turnId, emit: (event) => this.options.emit(turnId, event),
      bind: (entryId, items) => this.options.sessionFiles.bind(this.options.hostSessionId, entryId, items),
    })
    const unsubscribe = this.session.subscribe((event) => mapper.handle(event))
    try {
      await this.session.sendUserMessage(content)
      mapper.bindPersistedEntries(this.manager?.getEntries() ?? [])
      await mapper.flushBindings()
      this.stableItems = [...this.stableItems, ...mapper.snapshot()]
      if (this.interrupted.has(turnId) || mapper.wasInterrupted()) return { state: 'interrupted' }
      if (mapper.failed()) return { state: 'failed', error: { code: 'pi_model_failed', message: 'Pi model turn failed', retryable: false } }
      return { state: 'completed' }
    } catch (error) {
      if (this.interrupted.has(turnId)) return { state: 'interrupted' }
      throw error
    } finally {
      unsubscribe()
      this.broker.denyTurn(turnId)
      this.activeTurnId = undefined
      this.interrupted.delete(turnId)
    }
  }

  async interrupt(turnId: string): Promise<void> {
    if (!this.session || this.activeTurnId !== turnId) return
    this.interrupted.add(turnId)
    this.broker.denyTurn(turnId)
    this.session.abortCompaction()
    this.session.abortBranchSummary()
    this.session.abortRetry()
    this.session.abortBash()
    await this.session.abort()
  }

  respondInteraction(turnId: string, runtimeRequestId: string, workerGeneration: number, response: RemoteInteractionResponse): void {
    if (!this.broker.respond(runtimeRequestId, turnId, workerGeneration, response)) throw new Error('Pi interaction response is stale')
  }

  async snapshot(): Promise<RemoteSnapshotItem[]> {
    const bound = await this.options.sessionFiles.loadBindings(this.options.hostSessionId)
    const items = Object.values(bound).flat()
    const byId = new Map<string, RemoteSnapshotItem>()
    for (const item of [...items, ...this.stableItems]) byId.set(item.id, item)
    return [...byId.values()]
  }

  async dispose(): Promise<void> {
    if (this.activeTurnId) await this.interrupt(this.activeTurnId)
    this.broker.close()
    this.session?.dispose()
    this.session = undefined
    this.manager = undefined
  }
}

export const productionPiSessionManagerApi = {
  create: (cwd: string, sessionDir?: string) => SessionManager.create(cwd, sessionDir) as unknown as PiSessionManagerLike,
  open: (path: string, sessionDir?: string, cwdOverride?: string) => SessionManager.open(path, sessionDir, cwdOverride) as unknown as PiSessionManagerLike,
}
