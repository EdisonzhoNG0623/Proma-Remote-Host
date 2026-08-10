import type { IncomingMessage } from 'node:http'

export interface RemoteHostServerLimits {
  maxHeaderBytes: number
  maxBodyBytes: number
  maxJsonLineBytes: number
  maxConnections: number
  maxConcurrentRequests: number
  maxConcurrentProjectRequests: number
  maxConcurrentSessionRequests: number
  maxWebSocketConnections: number
  maxWebSocketBufferedBytes: number
  maxWebSocketMessagesPerWindow: number
  webSocketRateWindowMs: number
  webSocketHeartbeatMs: number
  headersTimeoutMs: number
  requestTimeoutMs: number
  keepAliveTimeoutMs: number
  maxHttpResponseBytes: number
  maxToolOutputBytes: number
  maxEventBytes: number
  maxBlobDiskBytes: number
}

export const DEFAULT_SERVER_LIMITS: Readonly<RemoteHostServerLimits> = Object.freeze({
  maxHeaderBytes: 16 * 1024,
  maxBodyBytes: 32 * 1024 * 1024,
  maxJsonLineBytes: 1024 * 1024,
  maxConnections: 64,
  maxConcurrentRequests: 32,
  maxConcurrentProjectRequests: 4,
  maxConcurrentSessionRequests: 8,
  maxWebSocketConnections: 16,
  maxWebSocketBufferedBytes: 512 * 1024,
  maxWebSocketMessagesPerWindow: 120,
  webSocketRateWindowMs: 10_000,
  webSocketHeartbeatMs: 15_000,
  headersTimeoutMs: 10_000,
  requestTimeoutMs: 30_000,
  keepAliveTimeoutMs: 5_000,
  maxHttpResponseBytes: 32 * 1024 * 1024,
  maxToolOutputBytes: 2 * 1024 * 1024,
  maxEventBytes: 256 * 1024,
  maxBlobDiskBytes: 2 * 1024 * 1024 * 1024,
})

export type BoundedResourceKind = 'http-response' | 'tool-output' | 'event' | 'blob-disk'

export function assertResourceSize(kind: BoundedResourceKind, size: number, limits = DEFAULT_SERVER_LIMITS): void {
  const maximum = kind === 'http-response' ? limits.maxHttpResponseBytes
    : kind === 'tool-output' ? limits.maxToolOutputBytes
      : kind === 'event' ? limits.maxEventBytes
        : limits.maxBlobDiskBytes
  if (!Number.isSafeInteger(size) || size < 0 || size > maximum) throw new HttpInputError(413, `${kind} exceeds configured limit`)
}

export class HttpInputError extends Error {
  constructor(readonly statusCode: number, message: string) {
    super(message)
    this.name = 'HttpInputError'
  }
}

export async function readRequestBody(request: IncomingMessage, maxBytes = DEFAULT_SERVER_LIMITS.maxBodyBytes): Promise<Buffer> {
  const contentLength = request.headers['content-length']
  if (typeof contentLength === 'string' && Number(contentLength) > maxBytes) throw new HttpInputError(413, 'Request body too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new HttpInputError(413, 'Request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, size)
}

export async function readJsonBody(request: IncomingMessage, maxBytes = DEFAULT_SERVER_LIMITS.maxBodyBytes): Promise<unknown> {
  const bytes = await readRequestBody(request, maxBytes)
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    throw new HttpInputError(400, 'Invalid JSON body')
  }
}
