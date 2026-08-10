import { describe, expect, test } from 'bun:test'
import { ProjectWatcher, type ProjectWatchBackend, type ProjectWatchBackendFactory } from './project-watcher.js'

describe('project-scoped watcher', () => {
  test('watches only registered projects, revalidates paths, and coalesces duplicate events', async () => {
    let notify: ((event: string, path: string) => void) | undefined
    const backend: ProjectWatchBackend = { close: async () => undefined }
    const factory: ProjectWatchBackendFactory = (_path, onEvent) => { notify = onEvent; return backend }
    const verified: string[] = []
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const registry = {
      projectRoot: '/opt/ai/projects',
      get: (id: string) => {
        if (id !== 'prj_alpha') throw new Error('missing')
        return { id, name: 'alpha' }
      },
      internalPath: () => '/opt/ai/projects/alpha',
    }
    const guard = { verifyPath: async (_root: string, _project: string, path: string) => { verified.push(path) }, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] }
    const watcher = new ProjectWatcher(registry, guard, (event) => events.push(event), { backendFactory: factory, debounceMs: 10 })
    await watcher.watch('prj_alpha')
    notify?.('change', '/opt/ai/projects/alpha/src/index.ts')
    notify?.('change', '/opt/ai/projects/alpha/src/index.ts')
    notify?.('unlink', '/opt/ai/projects/alpha/src/old.ts')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(verified).toEqual(['src/index.ts', 'src/old.ts'])
    expect(events).toEqual([{ projectId: 'prj_alpha', paths: ['src/index.ts', 'src/old.ts'], overflow: false }])
    await expect(watcher.watch('missing')).rejects.toThrow()
    await watcher.close()
  })

  test('marks coalesced watcher batches that overflow their bounded path set', async () => {
    let notify: ((event: string, path: string) => void) | undefined
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const registry = { projectRoot: '/opt/ai/projects', get: () => ({ id: 'prj_alpha', name: 'alpha' }), internalPath: () => '/opt/ai/projects/alpha' }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => undefined, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      { backendFactory: (_path, onEvent) => { notify = onEvent; return { close: async () => undefined } }, debounceMs: 5, maximumPaths: 1 },
    )
    await watcher.watch('prj_alpha')
    notify?.('change', '/opt/ai/projects/alpha/a.txt')
    notify?.('change', '/opt/ai/projects/alpha/b.txt')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toEqual([{ projectId: 'prj_alpha', paths: ['a.txt'], overflow: true }])
    await watcher.close()
  })

  test('reports backend errors and validation-queue saturation as overflow without unbounded helper concurrency', async () => {
    let notify: ((event: string, path: string) => void) | undefined
    let backendOverflow: (() => void) | undefined
    let active = 0
    let maximumActive = 0
    const releases: Array<() => void> = []
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const registry = { projectRoot: '/opt/ai/projects', get: () => ({ id: 'prj_alpha', name: 'alpha' }), internalPath: () => '/opt/ai/projects/alpha' }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => { active += 1; maximumActive = Math.max(maximumActive, active); await new Promise<void>((resolve) => releases.push(resolve)); active -= 1 }, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      {
        backendFactory: (_path, onEvent, onOverflow) => { notify = onEvent; backendOverflow = onOverflow; return { close: async () => undefined } },
        debounceMs: 5,
        maximumQueuedValidations: 3,
        maximumConcurrentValidations: 2,
      },
    )
    await watcher.watch('prj_alpha')
    for (let index = 0; index < 10; index += 1) notify?.('change', `/opt/ai/projects/alpha/${index}.txt`)
    backendOverflow?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(maximumActive).toBe(2)
    expect(events.some((event) => event.overflow)).toBe(true)
    for (const release of releases) release()
    await watcher.close()
  })

  test('periodic native generations surface silent backend loss as overflow', async () => {
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const generations = ['a'.repeat(64), 'b'.repeat(64)]
    const registry = { projectRoot: '/opt/ai/projects', get: () => ({ id: 'prj_alpha', name: 'alpha' }), internalPath: () => '/opt/ai/projects/alpha' }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => undefined, projectGeneration: async () => generations.shift() ?? 'b'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      { backendFactory: () => ({ close: async () => undefined }), debounceMs: 5, generationPollMs: 5 },
    )
    await watcher.watch('prj_alpha')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(events.some((event) => event.overflow && event.paths.length === 0)).toBe(true)
    await watcher.close()
  })

  test('closes a recursive backend immediately when runtime entry growth reaches its hard cap', async () => {
    let notify: ((event: string, path: string) => void) | undefined
    let closes = 0
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const registry = { projectRoot: '/opt/ai/projects', get: () => ({ id: 'prj_alpha', name: 'alpha' }), internalPath: () => '/opt/ai/projects/alpha' }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => undefined, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      { backendFactory: (_path, onEvent) => { notify = onEvent; return { close: async () => { closes += 1 } } }, debounceMs: 5, maximumWatchedEntries: 1 },
    )
    await watcher.watch('prj_alpha')
    notify?.('add', '/opt/ai/projects/alpha/one.txt')
    notify?.('add', '/opt/ai/projects/alpha/two.txt')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(closes).toBe(1)
    expect(events.some((event) => event.overflow)).toBe(true)
    await watcher.close()
  })

  test('counts entries discovered during backend initialization before declaring ready', async () => {
    let closes = 0
    const events: Array<{ projectId: string; paths: string[]; overflow: boolean }> = []
    const registry = { projectRoot: '/opt/ai/projects', get: () => ({ id: 'prj_alpha', name: 'alpha' }), internalPath: () => '/opt/ai/projects/alpha' }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => undefined, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      {
        backendFactory: (_path, onEvent) => {
          onEvent('addDir', '/opt/ai/projects/alpha/one')
          onEvent('addDir', '/opt/ai/projects/alpha/two')
          return { ready: Promise.resolve(), close: async () => { closes += 1 } }
        },
        debounceMs: 5,
        maximumWatchedEntries: 1,
      },
    )
    await watcher.watch('prj_alpha')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(closes).toBe(1)
    expect(events.some((event) => event.overflow)).toBe(true)
    await watcher.close()
  })

  test('drops paths that fail containment revalidation', async () => {
    let notify: ((event: string, path: string) => void) | undefined
    const events: unknown[] = []
    const registry = {
      projectRoot: '/opt/ai/projects',
      get: () => ({ id: 'prj_alpha', name: 'alpha' }),
      internalPath: () => '/opt/ai/projects/alpha',
    }
    const watcher = new ProjectWatcher(
      registry,
      { verifyPath: async () => { throw new Error('unsafe') }, projectGeneration: async () => 'a'.repeat(64), listTree: async () => [] },
      (event) => events.push(event),
      { backendFactory: (_path, onEvent) => { notify = onEvent; return { close: async () => undefined } }, debounceMs: 5 },
    )
    await watcher.watch('prj_alpha')
    notify?.('add', '/opt/ai/projects/alpha/link/escape')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events).toEqual([])
    await watcher.close()
  })
})
