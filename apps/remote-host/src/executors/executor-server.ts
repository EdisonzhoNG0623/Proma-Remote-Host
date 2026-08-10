import { randomBytes } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'
import { decodeExecutorMessage, type ExecutorRequest, type ExecutorResponse, type PeerCredentials } from './executor-contract.js'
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
  peerCredentialProvider: PeerCredentialProvider
  handleRequest: (request: ExecutorRequest) => Promise<Record<string, unknown>>
}

export interface RunningExecutorServer {
  close(): Promise<void>
}

function assertControlPeer(peer: PeerCredentials | null, options: ExecutorServerOptions): void {
  if (!peer) throw new Error('Control peer credentials unavailable')
  if (peer.uid !== options.expectedControlUid) throw new Error('Control peer UID mismatch')
  if (!options.unsafeDevSameUid && options.executorUid === options.expectedControlUid) throw new Error('Production executor and control UIDs must differ')
  if (options.unsafeDevSameUid && options.executorUid !== options.expectedControlUid) throw new Error('Unsafe development mode requires the same UID')
}

function writeResponse(socket: Socket, response: ExecutorResponse, maxJsonLineBytes: number): void {
  try { socket.write(encodeJsonLine(response, maxJsonLineBytes)) } catch { socket.destroy() }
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
  socket.write(encodeJsonLine(hello, options.maxJsonLineBytes))
  const decoder = new JsonLineDecoder(options.maxJsonLineBytes)
  socket.on('data', (chunk) => {
    try {
      for (const value of decoder.push(chunk)) {
        const message = decodeExecutorMessage(value)
        if (message.type !== 'executor.request') throw new Error('Executor server accepts request messages only')
        void options.handleRequest(message).then(
          (payload) => writeResponse(socket, { type: 'executor.response', requestId: message.requestId, ok: true, payload }, options.maxJsonLineBytes),
          (error: unknown) => writeResponse(socket, {
            type: 'executor.response', requestId: message.requestId, ok: false,
            error: { code: 'executor_request_failed', message: error instanceof Error ? error.message : 'Executor request failed' },
          }, options.maxJsonLineBytes),
        )
      }
    } catch {
      socket.destroy()
    }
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
  return {
    async close() {
      activeSocket?.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}
