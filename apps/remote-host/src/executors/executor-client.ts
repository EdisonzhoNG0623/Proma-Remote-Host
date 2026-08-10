import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'
import {
  authenticateExecutorHello,
  decodeExecutorMessage,
  type ExecutorAuthenticationPolicy,
  type ExecutorEvent,
  type ExecutorMethod,
  type ExecutorResponse,
  type PeerCredentials,
} from './executor-contract.js'
import { encodeJsonLine, JsonLineDecoder } from './json-line.js'

export interface ExecutorClientOptions extends ExecutorAuthenticationPolicy {
  socketPath: string
  maxJsonLineBytes: number
  handshakeTimeoutMs: number
  maxEventsPerRequest?: number
  peerCredentialProvider: (socket: Socket) => PeerCredentials | null | Promise<PeerCredentials | null>
}

export interface ExecutorRequestOptions {
  /** Omit for a long-lived request such as turn.submit. */
  timeoutMs?: number
  onEvent?: (event: ExecutorEvent) => void
}

export interface ExecutorClient {
  runtimeKind: RemoteRuntimeKind
  workerGeneration: number
  request(method: ExecutorMethod, payload: Record<string, unknown>, options?: number | ExecutorRequestOptions): Promise<Record<string, unknown>>
  close(): void
}

export class ExecutorTransportError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ExecutorTransportError'
  }
}

interface PendingRequest {
  method: ExecutorMethod
  payload: Record<string, unknown>
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  timer?: ReturnType<typeof setTimeout>
  onEvent?: (event: ExecutorEvent) => void
  nextSequence: number
  eventCount: number
}

function requestOptions(value: number | ExecutorRequestOptions | undefined): ExecutorRequestOptions {
  return typeof value === 'number' ? { timeoutMs: value } : value ?? { timeoutMs: 30_000 }
}

export async function connectExecutor(options: ExecutorClientOptions): Promise<ExecutorClient> {
  const socket = createConnection(options.socketPath)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const peerCredentials = await options.peerCredentialProvider(socket)
  const decoder = new JsonLineDecoder(options.maxJsonLineBytes)
  const pending = new Map<string, PendingRequest>()
  const expiredRequestIds = new Set<string>()
  const maximumEvents = options.maxEventsPerRequest ?? 100_000
  let authenticated = false
  let runtimeKind: RemoteRuntimeKind | null = null
  let workerGeneration = -1
  let handshakeResolve: (() => void) | undefined
  let handshakeReject: ((error: Error) => void) | undefined
  let failed = false
  const handshake = new Promise<void>((resolve, reject) => { handshakeResolve = resolve; handshakeReject = reject })
  const handshakeTimer = setTimeout(() => handshakeReject?.(new ExecutorTransportError('executor_handshake_timeout', 'Executor handshake timeout')), options.handshakeTimeoutMs)

  function fail(error: Error): void {
    if (failed) return
    failed = true
    handshakeReject?.(error)
    for (const item of pending.values()) {
      if (item.timer) clearTimeout(item.timer)
      item.reject(error)
    }
    pending.clear()
    expiredRequestIds.clear()
    socket.destroy()
  }

  function handleResponse(response: ExecutorResponse): void {
    const item = pending.get(response.requestId)
    if (!item) {
      if (expiredRequestIds.delete(response.requestId)) return
      throw new ExecutorTransportError('executor_unexpected_response', 'Executor response does not match a pending request')
    }
    pending.delete(response.requestId)
    if (item.timer) clearTimeout(item.timer)
    if (!response.ok) item.reject(new ExecutorTransportError(response.error?.code ?? 'executor_request_failed', response.error?.message ?? 'Executor request failed'))
    else item.resolve(response.payload ?? {})
  }

  function handleEvent(event: ExecutorEvent): void {
    const item = pending.get(event.requestId)
    if (!item || item.method !== 'turn.submit' || !item.onEvent) throw new ExecutorTransportError('executor_unexpected_event', 'Executor event does not match a streaming request')
    if (event.sequence !== item.nextSequence) throw new ExecutorTransportError('executor_event_sequence', 'Executor event sequence is invalid')
    if (item.payload.hostSessionId !== event.hostSessionId || item.payload.turnId !== event.turnId || item.payload.workerGeneration !== event.workerGeneration) throw new ExecutorTransportError('executor_event_scope', 'Executor event scope is invalid')
    item.eventCount += 1
    if (item.eventCount > maximumEvents) throw new ExecutorTransportError('executor_event_limit', 'Executor request event limit exceeded')
    item.nextSequence += 1
    item.onEvent(event)
  }

  socket.on('data', (chunk) => {
    try {
      for (const value of decoder.push(chunk)) {
        const message = decodeExecutorMessage(value)
        if (!authenticated) {
          if (message.type !== 'executor.hello') throw new Error('Executor hello must be the first message')
          authenticateExecutorHello(message, peerCredentials, options)
          runtimeKind = message.runtimeKind
          workerGeneration = message.workerGeneration
          authenticated = true
          clearTimeout(handshakeTimer)
          handshakeResolve?.()
          continue
        }
        if (message.type === 'executor.response') handleResponse(message)
        else if (message.type === 'executor.event') handleEvent(message)
        else throw new Error('Control client accepts response and event messages only')
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Executor protocol failure'))
    }
  })
  socket.once('error', (error) => fail(error))
  socket.once('close', () => fail(new ExecutorTransportError('executor_connection_closed', 'Executor connection closed')))
  await handshake.catch((error) => { socket.destroy(); throw error })

  return {
    runtimeKind: runtimeKind!,
    workerGeneration,
    request(method, payload, rawOptions) {
      if (failed || socket.destroyed) return Promise.reject(new ExecutorTransportError('executor_connection_closed', 'Executor connection closed'))
      const config = requestOptions(rawOptions)
      const requestId = randomUUID()
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const item: PendingRequest = { method, payload, resolve, reject, onEvent: config.onEvent, nextSequence: 1, eventCount: 0 }
        if (config.timeoutMs !== undefined) {
          if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) return reject(new Error('Executor timeout must be a positive integer'))
          item.timer = setTimeout(() => {
            pending.delete(requestId)
            if (expiredRequestIds.size >= 1_024) expiredRequestIds.delete(expiredRequestIds.values().next().value!)
            expiredRequestIds.add(requestId)
            reject(new ExecutorTransportError('executor_request_timeout', `Executor request timeout: ${method}`))
          }, config.timeoutMs)
        }
        pending.set(requestId, item)
        try {
          socket.write(encodeJsonLine({ type: 'executor.request', requestId, method, payload }, options.maxJsonLineBytes))
        } catch (error) {
          if (item.timer) clearTimeout(item.timer)
          pending.delete(requestId)
          reject(error instanceof Error ? error : new Error('Executor write failed'))
        }
      })
    },
    close() { socket.end() },
  }
}
