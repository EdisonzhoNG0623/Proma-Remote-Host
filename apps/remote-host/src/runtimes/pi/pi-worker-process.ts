import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { RemoteInteractionResponse, RemoteSnapshotItem } from '@proma/remote-host-protocol'
import type { PinnedAttachment } from '../../attachments/blob-store.js'
import { encodeJsonLine, JsonLineDecoder } from '../../executors/json-line.js'
import type { RuntimeEvent, RuntimeTurnResult } from '../../sessions/session-coordinator.js'
import type { PiWorkerModelProfile } from './pi-model-proxy.js'
import { PiSessionFiles } from './pi-session-files.js'
import { PiWorkerRuntime, productionPiSessionManagerApi } from './pi-worker-runtime.js'

const MAX_WORKER_LINE_BYTES = 1024 * 1024
const ID = /^[A-Za-z0-9_-]{1,200}$/

type WorkerMethod = 'session.initialize' | 'turn.submit' | 'turn.interrupt' | 'interaction.respond' | 'session.snapshot' | 'session.dispose'
interface WorkerRequest { type: 'worker.request'; requestId: string; method: WorkerMethod; payload: Record<string, unknown> }
interface WorkerResponse { type: 'worker.response'; requestId: string; ok: boolean; payload?: Record<string, unknown>; error?: { code: string; message: string } }
interface WorkerEvent { type: 'worker.event'; requestId: string; sequence: number; hostSessionId: string; turnId: string; workerGeneration: number; event: RuntimeEvent }
type WorkerMessage = WorkerRequest | WorkerResponse | WorkerEvent

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
function wellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(index + 1); if (next < 0xdc00 || next > 0xdfff) return false; index += 1 }
    else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}
function string(value: unknown, name: string, maximum = 16_384): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum || !wellFormed(value)) throw new Error(`Invalid ${name}`)
  return value
}
function identifier(value: unknown, name: string): string { const result = string(value, name, 200); if (!ID.test(result)) throw new Error(`Invalid ${name}`); return result }
function generation(value: unknown): number { if (!Number.isSafeInteger(value) || Number(value) < 1) throw new Error('Invalid worker generation'); return Number(value) }

function decodeWorkerRequest(value: unknown): WorkerRequest {
  if (!isRecord(value) || value.type !== 'worker.request' || !ID.test(String(value.requestId ?? '')) || !['session.initialize', 'turn.submit', 'turn.interrupt', 'interaction.respond', 'session.snapshot', 'session.dispose'].includes(String(value.method)) || !isRecord(value.payload)) throw new Error('Invalid Pi worker request')
  return { type: 'worker.request', requestId: String(value.requestId), method: value.method as WorkerMethod, payload: value.payload }
}

function decodeWorkerParentMessage(value: unknown): WorkerResponse | WorkerEvent {
  if (!isRecord(value) || !ID.test(String(value.requestId ?? ''))) throw new Error('Invalid Pi worker message')
  if (value.type === 'worker.response') {
    if (typeof value.ok !== 'boolean' || (value.payload !== undefined && !isRecord(value.payload)) || (value.error !== undefined && (!isRecord(value.error) || typeof value.error.code !== 'string' || typeof value.error.message !== 'string'))) throw new Error('Invalid Pi worker response')
    return { type: 'worker.response', requestId: String(value.requestId), ok: value.ok, ...(isRecord(value.payload) ? { payload: value.payload } : {}), ...(isRecord(value.error) ? { error: { code: String(value.error.code), message: String(value.error.message) } } : {}) }
  }
  if (value.type === 'worker.event') {
    if (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || !ID.test(String(value.hostSessionId ?? '')) || !ID.test(String(value.turnId ?? '')) || !Number.isSafeInteger(value.workerGeneration) || !isRecord(value.event) || typeof value.event.type !== 'string' || !isRecord(value.event.payload)) throw new Error('Invalid Pi worker event')
    return { type: 'worker.event', requestId: String(value.requestId), sequence: Number(value.sequence), hostSessionId: String(value.hostSessionId), turnId: String(value.turnId), workerGeneration: Number(value.workerGeneration), event: value.event as unknown as RuntimeEvent }
  }
  throw new Error('Invalid Pi worker message type')
}

function decodeModelProfile(value: unknown): PiWorkerModelProfile {
  if (!isRecord(value) || !isRecord(value.model) || !Array.isArray(value.model.input)) throw new Error('Invalid Pi model profile')
  const proxyBaseUrl = string(value.proxyBaseUrl, 'proxy base URL', 2_000)
  const url = new URL(proxyBaseUrl)
  if (url.protocol !== 'http:' || !['127.0.0.1', '::1', 'localhost'].includes(url.hostname)) throw new Error('Pi model proxy must be loopback HTTP')
  const input = value.model.input.map((item) => String(item))
  if (input.some((item) => item !== 'text' && item !== 'image') || !input.includes('text')) throw new Error('Invalid Pi model input capability')
  return {
    providerId: identifier(value.providerId, 'provider identifier'), modelId: string(value.modelId, 'model identifier', 500), api: string(value.api, 'model API', 100),
    proxyBaseUrl, proxyToken: string(value.proxyToken, 'proxy token', 500),
    model: {
      name: string(value.model.name, 'model name', 500), reasoning: value.model.reasoning === true,
      input: input as Array<'text' | 'image'>,
      contextWindow: generation(value.model.contextWindow), maxTokens: generation(value.model.maxTokens),
    },
  }
}

function decodeInteractionResponse(value: unknown, expectedGeneration: number): RemoteInteractionResponse {
  if (!isRecord(value) || !ID.test(String(value.interactionId ?? '')) || value.workerGeneration !== expectedGeneration || !['allowed', 'denied', 'answered', 'stale'].includes(String(value.status)) || typeof value.respondedAt !== 'string') throw new Error('Invalid Pi interaction response')
  if (value.optionId !== undefined && !ID.test(String(value.optionId))) throw new Error('Invalid Pi interaction response')
  if (value.answer !== undefined && (typeof value.answer !== 'string' || value.answer.length > 10_000)) throw new Error('Invalid Pi interaction response')
  return value as unknown as RemoteInteractionResponse
}

function decodeAttachment(value: unknown): PinnedAttachment {
  if (!isRecord(value)) throw new Error('Invalid Pi attachment')
  const kind = value.kind === 'image' ? 'image' : value.kind === 'file' ? 'file' : undefined
  if (!kind || !Number.isSafeInteger(value.size) || Number(value.size) < 0 || Number(value.size) > 25 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(String(value.sha256 ?? '')) || !isAbsolute(String(value.path ?? ''))) throw new Error('Invalid Pi attachment')
  return {
    blobId: identifier(value.blobId, 'blob identifier'), kind, name: string(value.name, 'attachment name', 500), mimeType: string(value.mimeType, 'attachment MIME type', 200),
    size: Number(value.size), sha256: String(value.sha256), path: String(value.path),
  }
}

function scrubbedWorkerEnvironment(runtimeStateRoot: string): NodeJS.ProcessEnv {
  const allowed = ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot']
  const env: NodeJS.ProcessEnv = { HOME: resolve(runtimeStateRoot, 'home') }
  for (const key of allowed) if (process.env[key] !== undefined) env[key] = process.env[key]
  return env
}

export class PiWorkerFencingError extends Error {
  readonly fencingUnconfirmed = true
  constructor(message: string, readonly worker: PiWorkerProcess, options?: ErrorOptions) { super(message, options); this.name = 'PiWorkerFencingError' }
}

export interface PiWorkerProcessOptions {
  runtimeStateRoot: string
  projectCwd: string
  hostSessionId: string
  workerGeneration: number
  projectInstructions?: string
  modelProfile: PiWorkerModelProfile
  permissionBrokerEnabled: boolean
  sideEffectToolsEnabled: boolean
  nativeSessionRef?: string
  executable?: string
  entrypoint?: string
  onSpawn?: (pid: number) => Promise<void>
}

interface PendingWorkerRequest {
  method: WorkerMethod
  payload: Record<string, unknown>
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  timer?: ReturnType<typeof setTimeout>
  onEvent?: (event: WorkerEvent) => void
  sequence: number
}

export class PiWorkerProcess {
  private readonly pending = new Map<string, PendingWorkerRequest>()
  nativeSessionRef = ''
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  private failed = false
  private exited = false
  private nextRequest = 0

  readonly pid: number

  private constructor(private readonly child: ChildProcess, readonly hostSessionId: string, readonly workerGeneration: number) {
    if (!child.pid) throw new Error('Pi worker PID unavailable')
    this.pid = child.pid
    this.exitPromise = new Promise((resolveExit) => child.once('exit', (code, signal) => { this.exited = true; resolveExit({ code, signal }) }))
    const decoder = new JsonLineDecoder(MAX_WORKER_LINE_BYTES)
    child.stdout!.on('data', (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) this.handleMessage(decodeWorkerParentMessage(raw))
      } catch (error) { this.fail(error instanceof Error ? error : new Error('Pi worker protocol failure')) }
    })
    child.stderr!.on('data', () => undefined)
    child.once('error', (error) => this.fail(error))
    child.once('exit', () => this.fail(new Error('Pi worker exited')))
  }

  static async start(options: PiWorkerProcessOptions): Promise<PiWorkerProcess> {
    await mkdir(resolve(options.runtimeStateRoot, 'home'), { recursive: true, mode: 0o700 })
    const executable = options.executable ?? process.execPath
    const entrypoint = options.entrypoint ?? process.argv[1]
    if (!entrypoint) throw new Error('Pi worker entrypoint unavailable')
    const args = [entrypoint, 'pi-worker', '--runtime-state-dir', options.runtimeStateRoot]
    const child = spawn(executable, args, {
      cwd: options.projectCwd, detached: process.platform !== 'win32', windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: scrubbedWorkerEnvironment(options.runtimeStateRoot),
    })
    const worker = new PiWorkerProcess(child, options.hostSessionId, options.workerGeneration)
    try {
      await options.onSpawn?.(worker.pid)
      const payload = await worker.request('session.initialize', {
        hostSessionId: options.hostSessionId, workerGeneration: options.workerGeneration, projectCwd: options.projectCwd,
        projectInstructions: options.projectInstructions, modelProfile: options.modelProfile,
        permissionBrokerEnabled: options.permissionBrokerEnabled, sideEffectToolsEnabled: options.sideEffectToolsEnabled,
        mode: options.nativeSessionRef === undefined ? 'create' : 'resume', nativeSessionRef: options.nativeSessionRef,
      }, 15_000)
      if (typeof payload.nativeSessionRef !== 'string' || payload.nativeSessionRef.length === 0) throw new Error('Pi worker native session reference unavailable')
      if (payload.nativeSessionRef !== options.nativeSessionRef && options.nativeSessionRef !== undefined) throw new Error('Pi worker resumed a different native session')
      worker.nativeSessionRef = payload.nativeSessionRef
      return worker
    } catch (error) {
      try { await worker.forceDispose() }
      catch (fenceError) { throw new PiWorkerFencingError('Pi worker initialization failed and the process could not be fenced', worker, { cause: new AggregateError([error, fenceError]) }) }
      throw error
    }
  }

  private handleMessage(message: WorkerResponse | WorkerEvent): void {
    const pending = this.pending.get(message.requestId)
    if (!pending) throw new Error('Pi worker message has no pending request')
    if (message.type === 'worker.event') {
      if (pending.method !== 'turn.submit' || !pending.onEvent || message.sequence !== pending.sequence + 1 || message.sequence > 100_000 || message.hostSessionId !== this.hostSessionId || message.workerGeneration !== this.workerGeneration || message.turnId !== pending.payload.turnId) throw new Error('Pi worker event scope is invalid')
      pending.sequence = message.sequence
      pending.onEvent(message)
      return
    }
    this.pending.delete(message.requestId)
    if (pending.timer) clearTimeout(pending.timer)
    if (message.ok) pending.resolve(message.payload ?? {})
    else pending.reject(new Error(message.error?.message ?? 'Pi worker request failed'))
  }

  private fail(error: Error): void {
    if (this.failed) return
    this.failed = true
    for (const pending of this.pending.values()) { if (pending.timer) clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear()
  }

  request(method: WorkerMethod, payload: Record<string, unknown>, timeoutMs?: number, onEvent?: (event: WorkerEvent) => void): Promise<Record<string, unknown>> {
    if (this.failed || !this.child.stdin?.writable) return Promise.reject(new Error('Pi worker is unavailable'))
    this.nextRequest += 1
    const requestId = `r_${this.nextRequest}`
    return new Promise((resolveRequest, reject) => {
      const pending: PendingWorkerRequest = { method, payload, resolve: resolveRequest, reject, onEvent, sequence: 0 }
      if (timeoutMs !== undefined) pending.timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(`Pi worker request timeout: ${method}`)) }, timeoutMs)
      this.pending.set(requestId, pending)
      try { this.child.stdin!.write(encodeJsonLine({ type: 'worker.request', requestId, method, payload }, MAX_WORKER_LINE_BYTES)) }
      catch (error) { if (pending.timer) clearTimeout(pending.timer); this.pending.delete(requestId); reject(error) }
    })
  }

  submitTurn(turnId: string, text: string, attachments: PinnedAttachment[], onEvent: (event: RuntimeEvent) => void): Promise<RuntimeTurnResult> {
    return this.request('turn.submit', { turnId, text, attachments }, undefined, (event) => onEvent(event.event)).then((value) => value as unknown as RuntimeTurnResult)
  }

  async interrupt(turnId: string): Promise<void> { await this.request('turn.interrupt', { turnId }, 15_000) }
  async respondInteraction(turnId: string, runtimeRequestId: string, workerGeneration: number, response: RemoteInteractionResponse): Promise<void> { await this.request('interaction.respond', { turnId, runtimeRequestId, workerGeneration, response }, 15_000) }
  async snapshot(): Promise<RemoteSnapshotItem[]> { const result = await this.request('session.snapshot', {}, 15_000); return Array.isArray(result.items) ? result.items as RemoteSnapshotItem[] : [] }

  private signal(signal: NodeJS.Signals): void {
    if (this.exited) return
    const pid = this.child.pid
    if (!pid) return
    try { process.kill(process.platform === 'win32' ? pid : -pid, signal) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    return Promise.race([this.exitPromise.then(() => true), new Promise<false>((resolveWait) => setTimeout(() => resolveWait(false), timeoutMs))])
  }

  async dispose(): Promise<void> {
    if (this.exited) return
    await this.request('session.dispose', {}, 10_000).catch(() => undefined)
    if (await this.waitForExit(5_000)) return
    this.signal('SIGTERM')
    if (await this.waitForExit(2_000)) return
    this.signal('SIGKILL')
    if (!await this.waitForExit(2_000)) throw new Error('Pi worker process could not be fenced')
  }

  async forceDispose(): Promise<void> {
    if (this.exited) return
    this.signal('SIGKILL')
    if (!await this.waitForExit(5_000)) throw new Error('Pi worker process could not be force fenced')
  }
}

export async function runPiWorkerChild(runtimeStateRoot: string): Promise<void> {
  const decoder = new JsonLineDecoder(MAX_WORKER_LINE_BYTES)
  let runtime: PiWorkerRuntime | undefined
  let hostSessionId: string | undefined
  let workerGeneration: number | undefined
  const requestSequences = new Map<string, number>()
  const turnRequestIds = new Map<string, string>()
  const parentPid = process.ppid
  let stopping = false

  const send = (message: WorkerMessage): void => {
    const encoded = encodeJsonLine(message, MAX_WORKER_LINE_BYTES)
    if (process.stdout.writableLength + encoded.byteLength > 4 * MAX_WORKER_LINE_BYTES) throw new Error('Pi worker output buffer limit exceeded')
    process.stdout.write(encoded)
  }
  const emit = (turnId: string, event: RuntimeEvent): void => {
    const requestId = turnRequestIds.get(turnId)
    if (!requestId || !hostSessionId || workerGeneration === undefined) throw new Error('Pi turn event has no active request')
    const sequence = (requestSequences.get(requestId) ?? 0) + 1
    requestSequences.set(requestId, sequence)
    send({ type: 'worker.event', requestId, sequence, hostSessionId, turnId, workerGeneration, event })
  }

  const handle = async (request: WorkerRequest): Promise<Record<string, unknown>> => {
    if (request.method === 'session.initialize') {
      if (runtime) throw new Error('Pi worker is already initialized')
      hostSessionId = identifier(request.payload.hostSessionId, 'Host session identifier')
      workerGeneration = generation(request.payload.workerGeneration)
      const projectCwd = string(request.payload.projectCwd, 'project cwd', 4_096)
      const normalizedProjectCwd = resolve(projectCwd)
      if (!isAbsolute(projectCwd) || normalizedProjectCwd !== projectCwd || (process.platform === 'linux' && !normalizedProjectCwd.startsWith('/opt/ai/projects/'))) throw new Error('Pi project cwd is outside the fixed project root')
      const projectInfo = await lstat(projectCwd)
      if (!projectInfo.isDirectory() || projectInfo.isSymbolicLink() || await realpath(projectCwd) !== projectCwd || resolve(process.cwd()) !== projectCwd) throw new Error('Pi project cwd is not a canonical project directory')
      const instructions = request.payload.projectInstructions === undefined ? undefined : string(request.payload.projectInstructions, 'project instructions', 512 * 1024)
      runtime = new PiWorkerRuntime({
        hostSessionId, workerGeneration, projectCwd, projectInstructions: instructions,
        modelProfile: decodeModelProfile(request.payload.modelProfile),
        permissionBrokerEnabled: request.payload.permissionBrokerEnabled === true,
        sideEffectToolsEnabled: request.payload.sideEffectToolsEnabled === true,
        sessionFiles: new PiSessionFiles(runtimeStateRoot, productionPiSessionManagerApi), emit,
      })
      if (request.payload.mode === 'create') return runtime.create()
      if (request.payload.mode === 'resume') return runtime.resume(string(request.payload.nativeSessionRef, 'native session reference', 4_096))
      throw new Error('Invalid Pi worker initialization mode')
    }
    if (!runtime) throw new Error('Pi worker is not initialized')
    if (request.method === 'turn.submit') {
      const turnId = identifier(request.payload.turnId, 'turn identifier')
      if (turnRequestIds.has(turnId)) throw new Error('Pi turn is already active')
      if (!Array.isArray(request.payload.attachments) || request.payload.attachments.length > 100) throw new Error('Invalid Pi turn attachments')
      const attachments = request.payload.attachments.map(decodeAttachment)
      if (attachments.reduce((total, attachment) => total + attachment.size, 0) > 40 * 1024 * 1024) throw new Error('Pi turn attachments exceed limit')
      turnRequestIds.set(turnId, request.requestId)
      try { return { ...await runtime.submitTurn(turnId, string(request.payload.text, 'turn text', 1_000_000), attachments) } }
      finally { turnRequestIds.delete(turnId); requestSequences.delete(request.requestId) }
    }
    if (request.method === 'turn.interrupt') { await runtime.interrupt(identifier(request.payload.turnId, 'turn identifier')); return {} }
    if (request.method === 'interaction.respond') {
      if (!isRecord(request.payload.response)) throw new Error('Invalid interaction response')
      const responseGeneration = generation(request.payload.workerGeneration)
      runtime.respondInteraction(identifier(request.payload.turnId, 'turn identifier'), identifier(request.payload.runtimeRequestId, 'runtime request identifier'), responseGeneration, decodeInteractionResponse(request.payload.response, responseGeneration))
      return {}
    }
    if (request.method === 'session.snapshot') return { items: await runtime.snapshot() }
    if (request.method === 'session.dispose') { stopping = true; await runtime.dispose(); setImmediate(() => process.exit(0)); return {} }
    throw new Error('Unsupported Pi worker method')
  }

  const watchdog = setInterval(() => {
    if (!stopping && process.ppid !== parentPid) {
      stopping = true
      void runtime?.dispose().finally(() => process.exit(1))
    }
  }, 1_000)
  watchdog.unref()
  process.stdin.on('data', (chunk) => {
    try {
      for (const value of decoder.push(chunk)) {
        const request = decodeWorkerRequest(value)
        void handle(request).then(
          (payload) => send({ type: 'worker.response', requestId: request.requestId, ok: true, payload }),
          () => send({ type: 'worker.response', requestId: request.requestId, ok: false, error: { code: 'pi_worker_request_failed', message: 'Pi worker request failed' } }),
        )
      }
    } catch { stopping = true; void runtime?.dispose().finally(() => process.exit(1)); if (!runtime) process.exit(1) }
  })
  process.stdin.once('end', () => { stopping = true; void runtime?.dispose().finally(() => process.exit(0)); if (!runtime) process.exit(0) })
  await new Promise<void>(() => undefined)
}
