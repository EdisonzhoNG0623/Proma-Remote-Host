import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import type { ExecutorRequest } from '../../executors/executor-contract.js'
import { PiExecutorSupervisor } from './pi-executor-supervisor.js'

const linuxDescribe = process.platform === 'linux' ? describe : describe.skip
const cleanup: string[] = []
afterEach(async () => Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))))

function request(method: ExecutorRequest['method'], payload: Record<string, unknown>): ExecutorRequest {
  return { type: 'executor.request', requestId: `r_${randomUUID()}`, method, payload }
}

function modelProfile() {
  return {
    providerId: 'proma-proxy', modelId: 'fixture-model', api: 'openai-completions',
    proxyBaseUrl: 'http://127.0.0.1:9', proxyToken: 'fixture-scoped-token',
    model: { name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 32_000, maxTokens: 2_000 },
  }
}

linuxDescribe('Pi Linux per-session worker process', () => {
  test('creates and resumes one exact native session with durable non-reused generations without a model call', async () => {
    const id = randomUUID()
    const project = `/opt/ai/projects/pi-fixture-${id}`
    const runtimeStateRoot = resolve(tmpdir(), `proma-pi-runtime-${id}`)
    cleanup.push(project, runtimeStateRoot)
    await mkdir(project, { recursive: true, mode: 0o700 })
    const supervisor = new PiExecutorSupervisor({
      runtimeStateRoot, permissionBrokerEnabled: true, sideEffectToolsEnabled: false,
      executable: process.execPath, entrypoint: resolve(import.meta.dir, '..', '..', 'index.ts'),
    })
    const emit = () => { throw new Error('create/resume must not emit turn events') }
    const created = await supervisor.handleRequest(request('session.create', { hostSessionId: 'host_1', projectCwd: project, projectInstructions: 'safe', modelProfile: modelProfile() }), emit)
    expect(String(created.nativeSessionRef)).toStartWith(`${runtimeStateRoot}/sessions/host_1/`)
    expect(created.workerGeneration).toBe(1)
    await supervisor.handleRequest(request('session.dispose', { hostSessionId: 'host_1', workerGeneration: 1 }), emit)
    const resumed = await supervisor.handleRequest(request('session.resume', { hostSessionId: 'host_1', projectCwd: project, projectInstructions: 'safe', modelProfile: modelProfile(), nativeSessionRef: created.nativeSessionRef }), emit)
    expect(resumed.nativeSessionRef).toBe(created.nativeSessionRef)
    expect(resumed.workerGeneration).toBe(2)
    await supervisor.close()
  }, 30_000)

  test('a restarted executor force-fences every durable stale worker before accepting sessions', async () => {
    const id = randomUUID()
    const project = `/opt/ai/projects/pi-recovery-${id}`
    const runtimeStateRoot = resolve(tmpdir(), `proma-pi-recovery-${id}`)
    cleanup.push(project, runtimeStateRoot)
    await mkdir(project, { recursive: true, mode: 0o700 })
    const options = {
      runtimeStateRoot, permissionBrokerEnabled: true, sideEffectToolsEnabled: false,
      executable: process.execPath, entrypoint: resolve(import.meta.dir, '..', '..', 'index.ts'),
    }
    const first = new PiExecutorSupervisor(options)
    await first.handleRequest(request('session.create', { hostSessionId: 'host_recovery', projectCwd: project, modelProfile: modelProfile() }), () => undefined)
    const restarted = new PiExecutorSupervisor(options)
    await restarted.recoverStaleWorkers()
    const next = await restarted.handleRequest(request('session.create', { hostSessionId: 'host_recovery', projectCwd: project, modelProfile: modelProfile() }), () => undefined)
    expect(next.workerGeneration).toBe(2)
    await restarted.close()
    await first.forceAll()
  }, 30_000)
})
