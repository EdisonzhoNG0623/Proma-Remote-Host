import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import type { TokenStore } from '../auth/token-store.js'
import { assertResourceSize, DEFAULT_SERVER_LIMITS, HttpInputError, type RemoteHostServerLimits } from './limits.js'
import { authenticateRequest, isAuthorizedRequest, routeRequest, sendJson, type RouterDependencies } from './router.js'

export interface BoundedWebSocketConnection {
  sendEvent(value: unknown): void
  onJsonMessage(handler: (value: unknown) => void): void
  onClose(handler: () => void): void
  close(code?: number, reason?: string): void
}

export interface BoundedWebSocketRequest {
  pathname: string
  principalId: string
  cursor?: string
}

export interface RemoteHostHttpServerOptions extends RouterDependencies {
  host: '127.0.0.1'
  port: number
  limits?: RemoteHostServerLimits
  onAuthorizedWebSocket?: (connection: BoundedWebSocketConnection, request: BoundedWebSocketRequest) => void
}

export interface RunningRemoteHostServer {
  host: string
  port: number
  close(): Promise<void>
}

export function createBoundedWebSocketConnection(socket: WebSocket, limits: RemoteHostServerLimits): BoundedWebSocketConnection {
  let rateWindowStartedAt = Date.now()
  let messagesInWindow = 0
  let messageHandlerInstalled = false
  return {
    sendEvent(value) {
      const serialized = JSON.stringify(value)
      const size = Buffer.byteLength(serialized, 'utf8')
      assertResourceSize('event', size, limits)
      if (socket.bufferedAmount + size > limits.maxWebSocketBufferedBytes) {
        socket.close(1013, 'slow_client')
        throw new Error('WebSocket outbound high-water mark exceeded')
      }
      socket.send(serialized)
    },
    onJsonMessage(handler) {
      if (messageHandlerInstalled) throw new Error('WebSocket JSON handler already installed')
      messageHandlerInstalled = true
      socket.on('message', (data, isBinary) => {
        const now = Date.now()
        if (now - rateWindowStartedAt >= limits.webSocketRateWindowMs) { rateWindowStartedAt = now; messagesInWindow = 0 }
        messagesInWindow += 1
        if (messagesInWindow > limits.maxWebSocketMessagesPerWindow) return socket.close(1008, 'rate_limit')
        if (isBinary) return socket.close(1003, 'binary_not_supported')
        try { handler(JSON.parse(data.toString()) as unknown) } catch { socket.close(1007, 'invalid_json') }
      })
    },
    onClose(handler) { socket.once('close', handler) },
    close(code = 1000, reason = '') { socket.close(code, Buffer.from(reason, 'utf8').subarray(0, 120).toString('utf8')) },
  }
}

export async function isAuthorizedWebSocketUpgrade(request: IncomingMessage, tokenStore: Pick<TokenStore, 'verify'>): Promise<boolean> {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  return pathname.startsWith('/v1/') && await isAuthorizedRequest(request, tokenStore)
}

function rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
  if (socket.destroyed) return
  socket.end(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

export async function startRemoteHostHttpServer(options: RemoteHostHttpServerOptions): Promise<RunningRemoteHostServer> {
  if (options.host !== '127.0.0.1') throw new Error('Remote Host may only listen on 127.0.0.1')
  const limits = options.limits ?? DEFAULT_SERVER_LIMITS
  const sockets = new Set<Socket>()
  let activeRequests = 0
  let activeProjectRequests = 0
  let activeSessionRequests = 0
  const acquireAuthorizedRequestSlot = (pathname: string): (() => void) | null => {
    const isProject = pathname.startsWith('/v1/projects')
    const isSession = pathname === '/v1/blobs' || pathname.startsWith('/v1/sessions') || pathname.startsWith('/v1/interactions')
    if (!isProject && !isSession) return () => undefined
    if (isProject && activeProjectRequests >= limits.maxConcurrentProjectRequests) return null
    if (isSession && activeSessionRequests >= limits.maxConcurrentSessionRequests) return null
    if (isProject) activeProjectRequests += 1
    if (isSession) activeSessionRequests += 1
    let released = false
    return () => {
      if (released) return
      released = true
      if (isProject) activeProjectRequests -= 1
      if (isSession) activeSessionRequests -= 1
    }
  }
  const webSocketServer = options.onAuthorizedWebSocket
    ? new WebSocketServer({ noServer: true, maxPayload: limits.maxJsonLineBytes, perMessageDeflate: false, clientTracking: true })
    : null

  const webSocketAlive = new WeakMap<WebSocket, boolean>()
  const heartbeat = webSocketServer ? setInterval(() => {
    for (const client of webSocketServer.clients) {
      if (webSocketAlive.get(client) === false) { client.terminate(); continue }
      webSocketAlive.set(client, false)
      if (client.readyState === 1) client.ping()
    }
  }, limits.webSocketHeartbeatMs) : null
  heartbeat?.unref()

  const server = createServer({ maxHeaderSize: limits.maxHeaderBytes }, (request: IncomingMessage, response: ServerResponse) => {
    if (activeRequests >= limits.maxConcurrentRequests) {
      response.shouldKeepAlive = false
      response.setHeader('connection', 'close')
      return sendJson(response, 503, { error: 'server_busy' }, limits.maxHttpResponseBytes)
    }
    activeRequests += 1
    let released = false
    const release = () => { if (!released) { released = true; activeRequests -= 1 } }
    response.once('finish', release)
    response.once('close', release)
    void routeRequest(request, response, { ...options, maxBodyBytes: limits.maxBodyBytes, maxResponseBytes: limits.maxHttpResponseBytes, acquireAuthorizedRequestSlot }).catch((error: unknown) => {
      if (response.headersSent) return response.destroy(error instanceof Error ? error : undefined)
      if (error instanceof HttpInputError) return sendJson(response, error.statusCode, { error: error.message })
      sendJson(response, 500, { error: 'internal_error' })
    })
  })
  server.headersTimeout = limits.headersTimeoutMs
  server.requestTimeout = limits.requestTimeoutMs
  server.keepAliveTimeout = limits.keepAliveTimeoutMs
  server.maxRequestsPerSocket = 100

  server.on('connection', (socket) => {
    if (sockets.size >= limits.maxConnections) return socket.destroy()
    sockets.add(socket)
    socket.setTimeout(limits.requestTimeoutMs, () => socket.destroy())
    socket.once('close', () => sockets.delete(socket))
  })

  server.on('upgrade', (request, socket, head) => {
    void (async () => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      if (!pathname.startsWith('/v1/')) return rejectUpgrade(socket, 404, 'Not Found')
      const principalId = await authenticateRequest(request, options.tokenStore)
      if (principalId === null) return rejectUpgrade(socket, 401, 'Unauthorized')
      if (!webSocketServer || !options.onAuthorizedWebSocket) return rejectUpgrade(socket, 404, 'Not Found')
      if (webSocketServer.clients.size >= limits.maxWebSocketConnections) return rejectUpgrade(socket, 503, 'Service Unavailable')
      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        webSocketAlive.set(webSocket, true)
        webSocket.on('pong', () => webSocketAlive.set(webSocket, true))
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const cursors = url.searchParams.getAll('cursor')
        if (cursors.length > 1 || (cursors[0]?.length ?? 0) > 1_000) return webSocket.close(1008, 'invalid_cursor')
        options.onAuthorizedWebSocket?.(
          createBoundedWebSocketConnection(webSocket, limits),
          { pathname, principalId, ...(cursors[0] === undefined ? {} : { cursor: cursors[0] }) },
        )
      })
    })().catch(() => rejectUpgrade(socket, 500, 'Internal Server Error'))
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error) }
    const onListening = () => { server.off('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(options.port, options.host)
  })
  const address = server.address() as AddressInfo

  return {
    host: address.address,
    port: address.port,
    async close() {
      for (const client of webSocketServer?.clients ?? []) client.terminate()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      if (heartbeat) clearInterval(heartbeat)
      webSocketServer?.close()
    },
  }
}
