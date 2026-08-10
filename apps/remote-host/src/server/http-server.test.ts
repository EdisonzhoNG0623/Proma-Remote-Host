import { describe, expect, test } from 'bun:test'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import type { WebSocket } from 'ws'
import { startTestServer } from '../testing/test-server.js'
import { createBoundedWebSocketConnection, isAuthorizedWebSocketUpgrade, startRemoteHostHttpServer } from './http-server.js'
import { assertResourceSize, DEFAULT_SERVER_LIMITS, readRequestBody } from './limits.js'

describe('Remote Host HTTP server', () => {
  test('healthz exposes only liveness', async () => {
    const server = await startTestServer()
    try {
      const response = await fetch(`http://${server.host}:${server.port}/healthz`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
    } finally {
      await server.cleanup()
    }
  })

  test('authenticates every v1 request before allocating hello resources', async () => {
    let helloCalls = 0
    const server = await startTestServer({ onHello: () => { helloCalls += 1 } })
    try {
      const base = `http://${server.host}:${server.port}`
      expect((await fetch(`${base}/v1/hello`)).status).toBe(401)
      expect((await fetch(`${base}/v1/hello`, { headers: { authorization: `Bearer prh_${'A'.repeat(43)}` } })).status).toBe(401)
      expect(helloCalls).toBe(0)
      const authorized = await fetch(`${base}/v1/hello`, { headers: { authorization: `Bearer ${server.pairing.token}` } })
      expect(authorized.status).toBe(200)
      expect((await authorized.json()).deployment).toEqual({ mode: 'unsafe-dev-same-uid', productionReady: false })
      expect(helloCalls).toBe(1)
    } finally {
      await server.cleanup()
    }
  })

  test('rejects an unauthenticated WebSocket upgrade before token verification or WS allocation', async () => {
    let verifyCalls = 0
    const request = { url: '/v1/sessions/session-1/events', headers: {} } as IncomingMessage
    expect(await isAuthorizedWebSocketUpgrade(request, { verify: async () => { verifyCalls += 1; return true } })).toBe(false)
    expect(verifyCalls).toBe(0)
    request.headers.authorization = `Bearer prh_${'A'.repeat(43)}`
    expect(await isAuthorizedWebSocketUpgrade(request, { verify: async () => { verifyCalls += 1; return false } })).toBe(false)
    expect(verifyCalls).toBe(1)
  })

  test('enforces bounded request input and has finite global resource limits', async () => {
    const request = Readable.from([Buffer.alloc(9)]) as IncomingMessage
    request.headers = { 'content-length': '9' }
    await expect(readRequestBody(request, 8)).rejects.toMatchObject({ statusCode: 413 })
    expect(DEFAULT_SERVER_LIMITS).toEqual(expect.objectContaining({
      maxHeaderBytes: 16 * 1024,
      maxConnections: 64,
      maxConcurrentRequests: 32,
      maxConcurrentProjectRequests: 4,
      maxConcurrentSessionRequests: 8,
      maxWebSocketConnections: 16,
      maxWebSocketBufferedBytes: 512 * 1024,
      maxToolOutputBytes: 2 * 1024 * 1024,
      maxEventBytes: 256 * 1024,
      maxBlobDiskBytes: 2 * 1024 * 1024 * 1024,
    }))
    expect(DEFAULT_SERVER_LIMITS.maxBodyBytes).toBeGreaterThanOrEqual(5 * 1024 * 1024 * 6)
    expect(DEFAULT_SERVER_LIMITS.maxHttpResponseBytes).toBeGreaterThanOrEqual(5 * 1024 * 1024 * 6)
    expect(() => assertResourceSize('event', DEFAULT_SERVER_LIMITS.maxEventBytes + 1)).toThrow('exceeds')
    expect(() => assertResourceSize('tool-output', DEFAULT_SERVER_LIMITS.maxToolOutputBytes)).not.toThrow()
  })

  test('does not expose a raw WebSocket sender and bounds every outgoing event', () => {
    const sent: string[] = []
    const closed: Array<[number, string]> = []
    const fake = { bufferedAmount: 0, send: (value: string) => sent.push(value), on: () => fake, close: (code: number, reason: string) => closed.push([code, reason]) } as unknown as WebSocket
    const connection = createBoundedWebSocketConnection(fake, { ...DEFAULT_SERVER_LIMITS, maxEventBytes: 16 })
    connection.sendEvent({ ok: true })
    expect(sent).toEqual(['{"ok":true}'])
    expect(() => connection.sendEvent({ message: 'x'.repeat(32) })).toThrow('exceeds')
    Object.defineProperty(fake, 'bufferedAmount', { value: DEFAULT_SERVER_LIMITS.maxWebSocketBufferedBytes, configurable: true })
    expect(() => connection.sendEvent({ ok: true })).toThrow('high-water')
    expect(closed).toContainEqual([1013, 'slow_client'])
    expect('send' in connection).toBe(false)
  })

  test('rate-limits inbound WebSocket messages before dispatch', () => {
    let messageListener: ((data: Buffer, isBinary: boolean) => void) | undefined
    const closed: Array<[number, string]> = []
    const fake = {
      bufferedAmount: 0,
      send: () => undefined,
      on: (event: string, listener: (data: Buffer, isBinary: boolean) => void) => { if (event === 'message') messageListener = listener; return fake },
      close: (code: number, reason: string) => closed.push([code, reason]),
    } as unknown as WebSocket
    let dispatched = 0
    const connection = createBoundedWebSocketConnection(fake, { ...DEFAULT_SERVER_LIMITS, maxWebSocketMessagesPerWindow: 2 })
    connection.onJsonMessage(() => { dispatched += 1 })
    messageListener?.(Buffer.from('{}'), false)
    messageListener?.(Buffer.from('{}'), false)
    messageListener?.(Buffer.from('{}'), false)
    expect(dispatched).toBe(2)
    expect(closed).toContainEqual([1008, 'rate_limit'])
  })

  test('bounds authorized request bodies before invoking a business handler', async () => {
    let handlerCalls = 0
    const server = await startRemoteHostHttpServer({
      host: '127.0.0.1', port: 0,
      tokenStore: { verify: async () => true },
      getHello: () => { throw new Error('not reached') },
      limits: { ...DEFAULT_SERVER_LIMITS, maxBodyBytes: 8 },
      handleAuthorizedRequest: async () => { handlerCalls += 1; return true },
    })
    try {
      const response = await fetch(`http://${server.host}:${server.port}/v1/testing`, {
        method: 'POST', headers: { authorization: `Bearer prh_${'A'.repeat(43)}` }, body: '123456789',
      })
      expect(response.status).toBe(413)
      expect(handlerCalls).toBe(0)
    } finally { await server.close() }
  })

  test('applies a lower authenticated project-route concurrency budget before reading more bodies', async () => {
    let enteredResolve!: () => void
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
    let releaseResolve!: () => void
    const release = new Promise<void>((resolve) => { releaseResolve = resolve })
    const server = await startRemoteHostHttpServer({
      host: '127.0.0.1', port: 0,
      tokenStore: { verify: async () => true },
      getHello: () => { throw new Error('not reached') },
      limits: { ...DEFAULT_SERVER_LIMITS, maxConcurrentProjectRequests: 1 },
      handleAuthorizedRequest: async () => { enteredResolve(); await release; return false },
    })
    const first = fetch(`http://127.0.0.1:${server.port}/v1/projects/prj_abcdefghijklmnop/tree`, { headers: { authorization: `Bearer prh_${'A'.repeat(43)}` } })
    await entered
    const busy = await fetch(`http://127.0.0.1:${server.port}/v1/projects/prj_abcdefghijklmnop/tree`, { method: 'POST', headers: { authorization: `Bearer prh_${'A'.repeat(43)}`, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(32) })
    expect(busy.status).toBe(503)
    releaseResolve()
    await first
    await server.close()
  })

  test('applies a lower authenticated session/blob concurrency budget before buffering bodies', async () => {
    let enteredResolve!: () => void
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
    let releaseResolve!: () => void
    const release = new Promise<void>((resolve) => { releaseResolve = resolve })
    const server = await startRemoteHostHttpServer({
      host: '127.0.0.1', port: 0,
      tokenStore: { verify: async () => true },
      getHello: () => { throw new Error('not reached') },
      limits: { ...DEFAULT_SERVER_LIMITS, maxConcurrentSessionRequests: 1 },
      handleAuthorizedRequest: async () => { enteredResolve(); await release; return false },
    })
    const authorization = { authorization: `Bearer prh_${'A'.repeat(43)}` }
    const first = fetch(`http://127.0.0.1:${server.port}/v1/sessions`, { headers: authorization })
    await entered
    const busy = await fetch(`http://127.0.0.1:${server.port}/v1/blobs`, { method: 'POST', headers: { ...authorization, 'content-type': 'application/octet-stream' }, body: Buffer.alloc(32) })
    expect(busy.status).toBe(503)
    releaseResolve()
    await first
    await server.close()
  })

  test('refuses a non-loopback listen host', async () => {
    await expect(startRemoteHostHttpServer({
      host: '0.0.0.0' as '127.0.0.1', port: 0,
      tokenStore: { verify: async () => true },
      getHello: () => { throw new Error('not reached') },
    })).rejects.toThrow('127.0.0.1')
  })
})
