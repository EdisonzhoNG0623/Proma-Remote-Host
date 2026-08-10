import { randomBytes } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'

const MAX_MODEL_REQUEST_BYTES = 10 * 1024 * 1024
const MAX_MODEL_RESPONSE_BYTES = 64 * 1024 * 1024

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PiModelProxyConfig {
  providerId: string
  modelId: string
  api: string
  upstreamBaseUrl: string
  auth: 'bearer' | 'x-api-key'
  credential: () => Promise<string>
  model: {
    name: string
    reasoning: boolean
    input: Array<'text' | 'image'>
    contextWindow: number
    maxTokens: number
  }
}

/** The only model configuration sent to the executor/worker. */
export interface PiWorkerModelProfile {
  providerId: string
  modelId: string
  api: string
  proxyBaseUrl: string
  proxyToken: string
  model: PiModelProxyConfig['model']
}

interface TokenScope { hostSessionId: string; expiresAt: number }

export class PiModelProxyBroker {
  private readonly tokens = new Map<string, TokenScope>()

  constructor(readonly config: PiModelProxyConfig, private readonly now = () => Date.now()) {
    const upstream = new URL(config.upstreamBaseUrl)
    if (upstream.protocol !== 'https:' && !(upstream.protocol === 'http:' && (upstream.hostname === '127.0.0.1' || upstream.hostname === '::1'))) throw new Error('Pi model upstream must use HTTPS or loopback HTTP')
    if (!config.providerId || !config.modelId || !config.api || config.model.contextWindow < 1 || config.model.maxTokens < 1) throw new Error('Invalid Pi model proxy configuration')
  }

  mint(hostSessionId: string, proxyBaseUrl: string, lifetimeMs = 12 * 60 * 60 * 1_000): PiWorkerModelProfile {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(hostSessionId) || !Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1_000) throw new Error('Invalid Pi model proxy scope')
    if (this.tokens.size >= 10_000) throw new Error('Pi model proxy token capacity exceeded')
    const proxyToken = randomBytes(32).toString('base64url')
    this.tokens.set(proxyToken, { hostSessionId, expiresAt: this.now() + lifetimeMs })
    return {
      providerId: this.config.providerId, modelId: this.config.modelId, api: this.config.api,
      proxyBaseUrl, proxyToken, model: { ...this.config.model, input: [...this.config.model.input] },
    }
  }

  touchSession(hostSessionId: string, lifetimeMs = 12 * 60 * 60 * 1_000): void {
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1_000) throw new Error('Invalid Pi model proxy lifetime')
    for (const scope of this.tokens.values()) if (scope.hostSessionId === hostSessionId) scope.expiresAt = this.now() + lifetimeMs
  }

  revokeForSession(hostSessionId: string): void {
    for (const [token, scope] of this.tokens) if (scope.hostSessionId === hostSessionId) this.tokens.delete(token)
  }

  authorize(authorization: string | undefined): TokenScope | null {
    if (!authorization?.startsWith('Bearer ')) return null
    const token = authorization.slice(7)
    const scope = this.tokens.get(token)
    if (!scope || scope.expiresAt <= this.now()) { if (scope) this.tokens.delete(token); return null }
    return scope
  }

  async upstreamRequest(pathAndQuery: string, headers: IncomingHttpHeaders, body: Uint8Array, fetchImpl: FetchLike = fetch): Promise<Response> {
    if (body.byteLength > MAX_MODEL_REQUEST_BYTES) throw new Error('Pi model request exceeds limit')
    if (!this.authorize(typeof headers.authorization === 'string' ? headers.authorization : undefined)) throw new Error('Pi model proxy authorization failed')
    const base = this.config.upstreamBaseUrl.endsWith('/') ? this.config.upstreamBaseUrl : `${this.config.upstreamBaseUrl}/`
    const relative = pathAndQuery.replace(/^\/+/, '')
    const upstream = new URL(relative, base)
    const baseUrl = new URL(base)
    const expectedPathPrefix = baseUrl.pathname.endsWith('/') ? baseUrl.pathname : `${baseUrl.pathname}/`
    if (upstream.origin !== baseUrl.origin || !upstream.pathname.startsWith(expectedPathPrefix)) throw new Error('Pi model proxy path escaped the configured upstream base')
    const forwarded = new Headers()
    for (const [name, rawValue] of Object.entries(headers)) {
      const lower = name.toLowerCase()
      if (['authorization', 'proxy-authorization', 'x-api-key', 'cookie', 'host', 'connection', 'content-length', 'transfer-encoding', 'upgrade'].includes(lower)) continue
      const values = Array.isArray(rawValue) ? rawValue : rawValue === undefined ? [] : [rawValue]
      for (const value of values) forwarded.append(name, value)
    }
    const secret = await this.config.credential()
    if (!secret || secret.length > 16_384) throw new Error('Pi provider credential is unavailable')
    if (this.config.auth === 'bearer') forwarded.set('authorization', `Bearer ${secret}`)
    else forwarded.set('x-api-key', secret)
    return fetchImpl(upstream, { method: 'POST', headers: forwarded, body: body as unknown as BodyInit })
  }
}

export interface RunningPiModelProxy {
  baseUrl: string
  close(): Promise<void>
}

async function readBoundedBody(request: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_MODEL_REQUEST_BYTES) throw new Error('Pi model request exceeds limit')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, size)
}

async function readBoundedResponse(response: Response): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    const chunk = Buffer.from(next.value)
    size += chunk.length
    if (size > MAX_MODEL_RESPONSE_BYTES) { await reader.cancel(); throw new Error('Pi model response exceeds limit') }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

export async function startPiModelProxy(broker: PiModelProxyBroker, options: { host?: string; port?: number; fetchImpl?: FetchLike } = {}): Promise<RunningPiModelProxy> {
  const host = options.host ?? '127.0.0.1'
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') throw new Error('Pi model proxy must bind loopback')
  let activeRequests = 0
  let server: Server
  server = createServer((request, response) => {
    if (activeRequests >= 32) { response.writeHead(503).end(); return }
    activeRequests += 1
    void (async () => {
      try {
        if (request.method !== 'POST' || !request.url?.startsWith('/')) { response.writeHead(405).end(); return }
        const body = await readBoundedBody(request)
        const upstream = await broker.upstreamRequest(request.url, request.headers, body, options.fetchImpl)
        const bytes = await readBoundedResponse(upstream)
        const responseHeaders: Record<string, string> = {}
        for (const name of ['content-type', 'x-request-id', 'request-id']) {
          const value = upstream.headers.get(name)
          if (value) responseHeaders[name] = value
        }
        response.writeHead(upstream.status, responseHeaders).end(bytes)
      } catch {
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' })
        response.end('{"error":"model_proxy_failed"}')
      } finally { activeRequests -= 1 }
    })()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, host, () => { server.off('error', reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Pi model proxy address unavailable')
  const displayHost = address.address.includes(':') ? `[${address.address}]` : address.address
  return {
    baseUrl: `http://${displayHost}:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  }
}
