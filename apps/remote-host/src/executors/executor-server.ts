import { randomBytes } from 'node:crypto'
import { chmod } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'
import { decodeExecutorMessage, type ExecutorRequest, type ExecutorResponse, type ExecutorStreamEventInput, type PeerCredentials } from './executor-contract.js'
import { encodeJsonLine, JsonLineDecoder } from './json-line.js'

export type PeerCredentialProvider = (socket: Socket) => PeerCredentials | null | Promise<PeerCredentials | null>

export interface ExecutorServerOptions {
  socketPath: string
  runtimeKind: RemoteRuntimeKind
  workerGeneration: number
  executorUid: number
  expectedControlUid: number
  unsafeDevSameUid: boolean
  maxJsonLineBytes: number
  maxBufferedBytes?: number
  peerCredentialProvider: PeerCredentialProvider
  handleRequest: (request: ExecutorRequest, emit: (event: ExecutorStreamEventInput) => void) => Promise<Record<string, unknown>>
  onControlDisconnect?: () => void | Promise<void>
}

export interface RunningExecutorServer {
  close(): Promise<void>
}

export class ExecutorRequestError extends Error {
  constructor(readonly code: string, readonly publicMessage: string) {
    super(publicMessage)
    this.name = 'ExecutorRequestError'
  }
}

function assertControlPeer(peer: PeerCredentials | null, options: ExecutorServerOptions): void {
  if (!peer) throw new Error('Control peer credentials unavailable')
  if (peer.uid !== options.expectedControlUid) throw new Error('Control peer UID mismatch')
  if (!options.unsafeDevSameUid && options.executorUid === options.expectedControlUid) throw new Error('Production executor and control UIDs must differ')
  if (options.unsafeDevSameUid && options.executorUid !== options.expectedControlUid) throw new Error('Unsafe development mode requires the same UID')
}

function writeMessage(socket: Socket, message: ExecutorResponse | Record<string, unknown>, options: ExecutorServerOptions): void {
  try {
    const encoded = encodeJsonLine(message, options.maxJsonLineBytes)
    const maximumBuffered = options.maxBufferedBytes ?? options.maxJsonLineBytes * 4
    if (socket.writableLength + encoded.byteLength > maximumBuffered) throw new Error('Executor output buffer limit exceeded')
    socket.write(encoded)
  } catch {
    socket.destroy()
  }
}

function publicError(error: unknown): { code: string; message: string } {
  return error instanceof ExecutorRequestError
    ? { code: error.code, message: error.publicMessage }
    : { code: 'executor_request_failed', message: 'Executor request failed' }
}

async function handleConnection(socket: Socket, options: ExecutorServerOptions): Promise<void> {
  assertControlPeer(await options.peerCredentialProvider(socket), options)
  const hello = {
    type: 'executor.hello' as const,
    protocolVersion: 1 as const,
    runtimeKind: options.runtimeKind,
    workerGeneration: options.workerGeneration,
    pid: process.pid,
    claimedUid: options.executorUid,
    nonce: randomBytes(18).toString('base64url'),
  }
  writeMessage(socket, hello, options)
  const decoder = new JsonLineDecoder(options.maxJsonLineBytes)
  const activeRequests = new Set<string>()
  socket.on('data', (chunk) => {
    try {
      for (const value of decoder.push(chunk)) {
        const message = decodeExecutorMessage(value)
        if (message.type !== 'executor.request') throw new Error('Executor server accepts request messages only')
        if (activeRequests.has(message.requestId)) throw new Error('Duplicate executor request identifier')
        activeRequests.add(message.requestId)
        let sequence = 0
        const emit = (event: ExecutorStreamEventInput): void => {
          if (!activeRequests.has(message.requestId) || socket.destroyed) throw new Error('Executor request is no longer active')
          sequence += 1
          writeMessage(socket, { type: 'executor.event', requestId: message.requestId, sequence, ...event }, options)
          if (socket.destroyed) throw new Error('Executor stream closed')
        }
        void options.handleRequest(message, emit).then(
          (payload) => {
            if (!activeRequests.delete(message.requestId)) return
            writeMessage(socket, { type: 'executor.response', requestId: message.requestId, ok: true, payload }, options)
          },
          (error: unknown) => {
            if (!activeRequests.delete(message.requestId)) return
            writeMessage(socket, { type: 'executor.response', requestId: message.requestId, ok: false, error: publicError(error) }, options)
          },
        )
      }
    } catch {
      socket.destroy()
    }
  })
  socket.once('close', () => {
    activeRequests.clear()
    try { void Promise.resolve(options.onControlDisconnect?.()).catch(() => process.stderr.write('Executor could not fence workers after control disconnect\n')) }
    catch { process.stderr.write('Executor could not fence workers after control disconnect\n') }
  })
  socket.once('end', () => {
    try { decoder.finish() } catch { socket.destroy() }
  })
}

export async function startExecutorServer(options: ExecutorServerOptions): Promise<RunningExecutorServer> {
  let activeSocket: Socket | null = null
  const server: Server = createServer((socket) => {
    if (activeSocket && !activeSocket.destroyed) return socket.destroy()
    activeSocket = socket
    socket.once('close', () => { if (activeSocket === socket) activeSocket = null })
    void handleConnection(socket, options).catch(() => socket.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.socketPath, () => { server.off('error', reject); resolve() })
  })
  if (process.platform !== 'win32') await chmod(options.socketPath, 0o600)
  return {
    async close() {
      activeSocket?.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}
