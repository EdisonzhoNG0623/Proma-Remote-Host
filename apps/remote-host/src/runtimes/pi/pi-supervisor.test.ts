import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiExecutorSupervisor } from './pi-executor-supervisor.js'
import type { PiWorkerProcess } from './pi-worker-process.js'

describe('Pi executor fencing confirmation', () => {
  test('does not report force-fence success or forget an active worker when its ledger record is missing and kill is unconfirmed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'proma-pi-supervisor-'))
    try {
      const supervisor = new PiExecutorSupervisor({ runtimeStateRoot: root, permissionBrokerEnabled: false, sideEffectToolsEnabled: false })
      const fakeProcess = { forceDispose: async () => { throw new Error('kill unconfirmed') } } as unknown as PiWorkerProcess
      const internals = supervisor as unknown as { workers: Map<string, { process: PiWorkerProcess; generation: number }> }
      internals.workers.set('host_1', { process: fakeProcess, generation: 1 })
      await expect(supervisor.forceDispose('host_1')).rejects.toThrow('kill unconfirmed')
      expect(internals.workers.has('host_1')).toBe(true)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('linearizes start and force lifecycle operations for the same Host session', async () => {
    const root = await mkdtemp(join(tmpdir(), 'proma-pi-lifecycle-'))
    try {
      const supervisor = new PiExecutorSupervisor({ runtimeStateRoot: root, permissionBrokerEnabled: false, sideEffectToolsEnabled: false })
      const internals = supervisor as unknown as { runLifecycle<T>(hostSessionId: string, operation: () => Promise<T>): Promise<T> }
      const order: string[] = []
      let release: (() => void) | undefined
      const start = internals.runLifecycle('host_1', async () => { order.push('start'); await new Promise<void>((resolve) => { release = resolve }); order.push('start_done') })
      const force = internals.runLifecycle('host_1', async () => { order.push('force') })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(order).toEqual(['start'])
      release?.()
      await Promise.all([start, force])
      expect(order).toEqual(['start', 'start_done', 'force'])
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
