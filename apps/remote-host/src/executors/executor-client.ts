import { randomUUID } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'
import {
  authenticateExecutorHello,
  decodeExecutorMessage,
  type ExecutorAuthenticationPolicy,
  type ExecutorMethod,
  type ExecutorResponse,
  type PeerCredentials,
} from './executor-contract.js'
import { encodeJsonLine, JsonLineDecoder } from './json-line.js'

export interface ExecutorClientOptions extends ExecutorAuthenticationPolicy {
  socketPath: string
  maxJsonLineBytes: number
  handshakeTimeoutMs: number
  peerCredentialProvider: (socket: Socket) => PeerCredentials | null | Promise<PeerCredentials | null>
}

export interface ExecutorClient {
  runtimeKind: RemoteRuntimeKind
  workerGeneration: number
  request(method: ExecutorMethod, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>
  close(): void
}

interface PendingRequest {
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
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
  let authenticated = false
  let runtimeKind: RemoteRuntimeKind | null = null
  let workerGeneration = -1
  let handshakeResolve: (() => void) | undefined
  let handshakeReject: ((error: Error) => void) | undefined
  const handshake = new Promise<void>((resolve, reject) => { handshakeResolve = resolve; handshakeReject = reject })
  const handshakeTimer = setTimeout(() => handshakeReject?.(new Error('Executor handshake timeout')), options.handshakeTimeoutMs)

  function fail(error: Error): void {
    handshakeReject?.(error)
    for (const item of pending.values()) {
      clearTimeout(item.timer)
      item.reject(error)
    }
    pending.clear()
    socket.destroy()
  }

  function handleResponse(response: ExecutorResponse): void {
    const item = pending.get(response.requestId)
    if (!item) return
    pending.delete(response.requestId)
    clearTimeout(item.timer)
    if (!response.ok) item.reject(new Error(response.error?.message ?? 'Executor request failed'))
    else item.resolve(response.payload ?? {})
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
        if (message.type !== 'executor.response') throw new Error('Control client accepts response messages only')
        handleResponse(message)
      }
    } catch (error) {
      fail(error instanceof Error ? error : new Error('Executor protocol failure'))
    }
  })
  socket.once('error', (error) => fail(error))
  socket.once('close', () => fail(new Error('Executor connection closed')))
  await handshake.catch((error) => { socket.destroy(); throw error })

  return {
    runtimeKind: options.runtimeKind,
    workerGeneration,
    request(method, payload, timeoutMs = 30_000) {
      const requestId = randomUUID()
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId)
          reject(new Error(`Executor request timeout: ${method}`))
        }, timeoutMs)
        pending.set(requestId, { resolve, reject, timer })
        try {
          socket.write(encodeJsonLine({ type: 'executor.request', requestId, method, payload }, options.maxJsonLineBytes))
        } catch (error) {
          clearTimeout(timer)
          pending.delete(requestId)
          reject(error instanceof Error ? error : new Error('Executor write failed'))
        }
      })
    },
    close() { socket.end() },
  }
}
