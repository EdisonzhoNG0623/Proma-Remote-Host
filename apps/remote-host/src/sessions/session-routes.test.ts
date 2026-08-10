import { describe, expect, test } from 'bun:test'
import type { BoundedAuthorizedRequest } from '../server/router.js'
import { createSessionRouteHandler } from './session-routes.js'

function request(method: string, pathname: string, options: { body?: unknown; raw?: Buffer; contentType?: string; headers?: Record<string, string>; query?: Record<string, string> } = {}): BoundedAuthorizedRequest {
  return {
    method, pathname, principalId: 'token-a', query: options.query ?? {}, headers: options.headers ?? {},
    contentType: options.contentType ?? (options.body === undefined ? undefined : 'application/json'),
    body: options.raw ?? (options.body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(options.body))),
  }
}

function fixture() {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const coordinator = {
    listSessions: async (...args: unknown[]) => { calls.push({ method: 'list', args }); return [] },
    createSession: async (...args: unknown[]) => { calls.push({ method: 'create', args }); return { hostSessionId: '00000000-0000-4000-8000-000000000001', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', state: 'idle', createdAt: 'now', updatedAt: 'now' } },
    getSession: async (...args: unknown[]) => { calls.push({ method: 'get', args }); return {} as never },
    snapshot: async (...args: unknown[]) => { calls.push({ method: 'snapshot', args }); return { snapshot: {}, tailCursor: 'cursor' } as never },
    turnByClientId: async (...args: unknown[]) => { calls.push({ method: 'byClient', args }); return undefined },
    submitTurn: async (...args: unknown[]) => { calls.push({ method: 'submit', args }); return { state: 'accepted' } as never },
    interrupt: async (...args: unknown[]) => { calls.push({ method: 'interrupt', args }); return { state: 'started' } as never },
    respondInteraction: async (...args: unknown[]) => { calls.push({ method: 'respond', args }); return { interactionId: 'interaction-a', workerGeneration: 1, status: 'stale', respondedAt: 'now' } as never },
  }
  const blobs = { upload: async (...args: unknown[]) => { calls.push({ method: 'upload', args }); return { blobId: 'blob_x', name: 'a.txt', mimeType: 'text/plain', size: 1, sha256: 'a'.repeat(64), expiresAt: 'now' } } }
  const responses: Array<{ status: number; value: unknown }> = []
  const handler = createSessionRouteHandler({ coordinator: coordinator as never, blobs })
  const respond = { json: (status: number, value: unknown) => { responses.push({ status, value }) } }
  return { calls, responses, handler, respond }
}

describe('session HTTP routes', () => {
  test('creates and lists only under the authenticated principal without accepting a root path', async () => {
    const { calls, responses, handler, respond } = fixture()
    await handler(request('GET', '/v1/sessions', { query: { projectId: 'prj_alpha', runtimeKind: 'pi' } }), respond)
    await handler(request('POST', '/v1/sessions', { body: { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk' } }), respond)
    await handler(request('POST', '/v1/sessions', { body: { projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', rootPath: '/tmp' } }), respond)
    expect(calls[0]).toEqual({ method: 'list', args: ['token-a', { projectId: 'prj_alpha', runtimeKind: 'pi' }] })
    expect(calls[1]?.method).toBe('create')
    expect(responses.map((response) => response.status)).toEqual([200, 201, 400])
  })

  test('uploads raw bytes with bounded metadata headers and principal ownership', async () => {
    const { calls, responses, handler, respond } = fixture()
    await handler(request('POST', '/v1/blobs', { raw: Buffer.from('x'), contentType: 'text/plain', headers: { 'x-proma-session-id': '00000000-0000-4000-8000-000000000001', 'x-proma-file-name': 'a.txt', 'x-proma-sha256': 'a'.repeat(64) } }), respond)
    expect(calls[0]?.method).toBe('upload')
    expect((calls[0]?.args[0] as { principalId: string }).principalId).toBe('token-a')
    expect(responses[0]?.status).toBe(201)
  })

  test('returns stale interaction responses as conflict and exposes by-client-id lookup', async () => {
    const { calls, responses, handler, respond } = fixture()
    await handler(request('POST', '/v1/interactions/interaction-a/respond', { body: { workerGeneration: 1, status: 'denied' } }), respond)
    await handler(request('GET', '/v1/sessions/00000000-0000-4000-8000-000000000001/turns/by-client-id/client-a'), respond)
    expect(calls.map((call) => call.method)).toEqual(['respond', 'byClient'])
    expect(responses.map((response) => response.status)).toEqual([409, 404])
  })
})
