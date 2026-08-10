import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RemoteHostHello } from '@proma/remote-host-protocol'
import { readBearerToken, type TokenStore } from '../auth/token-store.js'
import { DEFAULT_SERVER_LIMITS, readRequestBody } from './limits.js'

export interface BoundedAuthorizedRequest {
  method: string
  pathname: string
  contentType?: string
  body: Buffer
}

export interface BoundedHttpResponder {
  json(statusCode: number, value: unknown): void
}

export interface RouterDependencies {
  tokenStore: Pick<TokenStore, 'verify'>
  getHello: () => RemoteHostHello | Promise<RemoteHostHello>
  maxBodyBytes?: number
  maxResponseBytes?: number
  acquireAuthorizedRequestSlot?: (pathname: string) => (() => void) | null
  handleAuthorizedRequest?: (request: BoundedAuthorizedRequest, responder: BoundedHttpResponder) => boolean | Promise<boolean>
}

export function sendJson(response: ServerResponse, statusCode: number, value: unknown, maxBytes = DEFAULT_SERVER_LIMITS.maxHttpResponseBytes): void {
  let body = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8')
  if (body.length > maxBytes) {
    statusCode = 500
    body = Buffer.from('{"error":"response_too_large"}\n', 'utf8')
  }
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

export async function isAuthorizedRequest(request: IncomingMessage, tokenStore: Pick<TokenStore, 'verify'>): Promise<boolean> {
  const token = readBearerToken(request.headers.authorization)
  return token !== null && await tokenStore.verify(token)
}

export async function routeRequest(request: IncomingMessage, response: ServerResponse, dependencies: RouterDependencies): Promise<void> {
  const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
  if (pathname === '/healthz') {
    if (request.method !== 'GET') return sendJson(response, 405, { error: 'method_not_allowed' })
    return sendJson(response, 200, { ok: true })
  }

  if (!pathname.startsWith('/v1/')) return sendJson(response, 404, { error: 'not_found' })
  if (!await isAuthorizedRequest(request, dependencies.tokenStore)) {
    response.shouldKeepAlive = false
    response.setHeader('connection', 'close')
    response.setHeader('www-authenticate', 'Bearer')
    return sendJson(response, 401, { error: 'unauthorized' }, dependencies.maxResponseBytes)
  }

  const release = dependencies.acquireAuthorizedRequestSlot?.(pathname)
  if (release === null) return sendJson(response, 503, { error: 'server_busy' }, dependencies.maxResponseBytes)
  try {
    const body = await readRequestBody(request, dependencies.maxBodyBytes ?? DEFAULT_SERVER_LIMITS.maxBodyBytes)
    if (pathname === '/v1/hello') {
      if (request.method !== 'GET') return sendJson(response, 405, { error: 'method_not_allowed' }, dependencies.maxResponseBytes)
      if (body.length > 0) return sendJson(response, 400, { error: 'unexpected_body' }, dependencies.maxResponseBytes)
      return sendJson(response, 200, await dependencies.getHello(), dependencies.maxResponseBytes)
    }

    if (dependencies.handleAuthorizedRequest) {
      const boundedRequest: BoundedAuthorizedRequest = {
        method: request.method ?? 'GET',
        pathname,
        contentType: typeof request.headers['content-type'] === 'string' ? request.headers['content-type'] : undefined,
        body,
      }
      const responder: BoundedHttpResponder = {
        json: (statusCode, value) => sendJson(response, statusCode, value, dependencies.maxResponseBytes),
      }
      if (await dependencies.handleAuthorizedRequest(boundedRequest, responder)) return
    }
    sendJson(response, 404, { error: 'not_found' })
  } finally { release?.() }
}
