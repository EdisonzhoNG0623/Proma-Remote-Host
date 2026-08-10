import { describe, expect, test } from 'bun:test'
import type { BoundedAuthorizedRequest } from '../server/router.js'
import { createProjectRouteHandler } from './project-routes.js'

function request(method: string, pathname: string, body?: unknown): BoundedAuthorizedRequest {
  return { method, pathname, principalId: 'authenticated', headers: {}, query: {}, contentType: body === undefined ? undefined : 'application/json', body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) }
}

describe('project HTTP routes', () => {
  test('never accepts caller-controlled rootPath and exposes only opaque project records', async () => {
    const created: unknown[] = []
    const handler = createProjectRouteHandler({
      registry: { list: async () => [{ id: 'prj_abcdefghijklmnop', name: 'alpha' }], create: async (name) => { created.push(name); return { id: 'prj_createdcreated1', name: String(name) } } },
      files: { tree: async () => [], readText: async () => ({ path: 'x', text: '', sha256: '0'.repeat(64), size: 0 }), saveText: async () => ({ path: 'x', sha256: '0'.repeat(64), size: 0 }) },
      git: { status: async () => ({ porcelainV2: '' }), diff: async () => ({ patch: '' }) },
    })
    const responses: Array<{ status: number; value: unknown }> = []
    const responder = { json: (status: number, value: unknown) => responses.push({ status, value }) }
    expect(await handler(request('POST', '/v1/projects', { name: 'beta', rootPath: '/tmp/escape' }), responder)).toBe(true)
    expect(responses.at(-1)).toEqual({ status: 400, value: { error: 'invalid_path' } })
    expect(created).toEqual([])
    await handler(request('GET', '/v1/projects'), responder)
    expect(JSON.stringify(responses.at(-1))).not.toContain('/opt/ai/projects')
  })

  test('routes tree, text, status, and diff without path-bearing URL components', async () => {
    const calls: string[] = []
    const id = 'prj_abcdefghijklmnop'
    const handler = createProjectRouteHandler({
      registry: { list: async () => [], create: async () => ({ id, name: 'alpha' }) },
      files: {
        tree: async () => { calls.push('tree'); return [] },
        readText: async (_id, path) => { calls.push(`read:${String(path)}`); return { path: String(path), text: 'x', sha256: '0'.repeat(64), size: 1 } },
        saveText: async (_id, input) => { calls.push(`save:${input.path}`); return { path: input.path, sha256: '1'.repeat(64), size: 1 } },
      },
      git: { status: async () => { calls.push('status'); return { porcelainV2: '' } }, diff: async (_id, path) => { calls.push(`diff:${String(path)}`); return { patch: '' } } },
    })
    const responder = { json: () => undefined }
    await handler(request('GET', `/v1/projects/${id}/tree`), responder)
    await handler(request('POST', `/v1/projects/${id}/files/read`, { path: 'src/index.ts' }), responder)
    await handler(request('PUT', `/v1/projects/${id}/files`, { path: 'src/index.ts', text: 'x', ifMatchSha256: '0'.repeat(64) }), responder)
    await handler(request('GET', `/v1/projects/${id}/git/status`), responder)
    await handler(request('POST', `/v1/projects/${id}/git/diff`, { path: 'src/index.ts' }), responder)
    expect(calls).toEqual(['tree', 'read:src/index.ts', 'save:src/index.ts', 'status', 'diff:src/index.ts'])
  })
})
