import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectExecutor } from './executor-client.js'
import { authenticateExecutorHello, decodeExecutorMessage, type ExecutorHello } from './executor-contract.js'
import { startExecutorServer } from './executor-server.js'
import { encodeJsonLine, JsonLineDecoder } from './json-line.js'

const directories: string[] = []
afterEach(async () => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))))

function hello(overrides: Partial<ExecutorHello> = {}): ExecutorHello {
  return { type: 'executor.hello', protocolVersion: 1, runtimeKind: 'pi', workerGeneration: 1, pid: 100, claimedUid: 2001, nonce: 'abcdefghijklmnop', ...overrides }
}

describe('executor contract', () => {
  test('allows only adapter RPC methods and rejects control-plane admin/file methods', () => {
    expect(decodeExecutorMessage({ type: 'executor.request', requestId: 'r1', method: 'runtime.probe', payload: {} })).toMatchObject({ method: 'runtime.probe' })
    expect(decodeExecutorMessage({ type: 'executor.request', requestId: 'r4', method: 'interaction.respond', payload: {} })).toMatchObject({ method: 'interaction.respond' })
    expect(decodeExecutorMessage({ type: 'executor.request', requestId: 'r5', method: 'session.forceDispose', payload: {} })).toMatchObject({ method: 'session.forceDispose' })
    expect(() => decodeExecutorMessage({ type: 'executor.request', requestId: 'r2', method: 'admin.pair', payload: {} })).toThrow()
    expect(() => decodeExecutorMessage({ type: 'executor.request', requestId: 'r3', method: 'fs.readFile', payload: {} })).toThrow()
  })

  test('production requires verified peer UID/runtime and fails closed without peer credentials', () => {
    expect(() => authenticateExecutorHello(hello(), { uid: 2001, pid: 100 }, { runtimeKind: 'pi', expectedExecutorUid: 2001, controlUid: 1001, unsafeDevSameUid: false })).not.toThrow()
    expect(() => authenticateExecutorHello(hello(), null, { runtimeKind: 'pi', expectedExecutorUid: 2001, controlUid: 1001, unsafeDevSameUid: false })).toThrow('unavailable')
    expect(() => authenticateExecutorHello(hello({ runtimeKind: 'codex' }), { uid: 2001 }, { runtimeKind: 'pi', expectedExecutorUid: 2001, controlUid: 1001, unsafeDevSameUid: false })).toThrow('runtime kind')
    expect(() => authenticateExecutorHello(hello({ claimedUid: 2002 }), { uid: 2001 }, { runtimeKind: 'pi', expectedExecutorUid: 2001, controlUid: 1001, unsafeDevSameUid: false })).toThrow('UID mismatch')
  })

  test('same-UID transport works only with the explicit unsafe policy', () => {
    const sameUidHello = hello({ claimedUid: 1001 })
    expect(() => authenticateExecutorHello(sameUidHello, { uid: 1001 }, { runtimeKind: 'pi', controlUid: 1001, unsafeDevSameUid: true })).not.toThrow()
    expect(() => authenticateExecutorHello(sameUidHello, { uid: 1001 }, { runtimeKind: 'pi', expectedExecutorUid: 1001, controlUid: 1001, unsafeDevSameUid: false })).toThrow('must differ')
    expect(() => authenticateExecutorHello(sameUidHello, { uid: 1001 }, { runtimeKind: 'pi', expectedExecutorUid: 1001, controlUid: 1001, unsafeDevSameUid: true })).toThrow()
  })

  test('bounds JSON line memory and preserves UTF-8 split across chunks', () => {
    const decoder = new JsonLineDecoder(64)
    const encoded = Buffer.from(`${JSON.stringify({ value: '你' })}\n`, 'utf8')
    const characterStart = encoded.indexOf(Buffer.from('你', 'utf8'))
    expect(decoder.push(encoded.subarray(0, characterStart + 1))).toEqual([])
    expect(decoder.push(encoded.subarray(characterStart + 1))).toEqual([{ value: '你' }])
    expect(() => new JsonLineDecoder(16).push('x'.repeat(17))).toThrow('exceeds')
    expect(() => encodeJsonLine({ value: 'x'.repeat(30) }, 16)).toThrow('exceeds')
  })

  test('round-trips an allowlisted request over the development socket', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-executor-test-'))
    directories.push(directory)
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\proma-executor-${randomUUID()}` : join(directory, 'executor.sock')
    const credentials = async () => ({ uid: 1001 })
    const server = await startExecutorServer({
      socketPath, runtimeKind: 'pi', workerGeneration: 7, executorUid: 1001, expectedControlUid: 1001,
      unsafeDevSameUid: true, maxJsonLineBytes: 64 * 1024, peerCredentialProvider: credentials,
      handleRequest: async (request) => ({ method: request.method, available: false }),
    })
    try {
      const client = await connectExecutor({
        socketPath, runtimeKind: 'pi', controlUid: 1001, unsafeDevSameUid: true,
        maxJsonLineBytes: 64 * 1024, handshakeTimeoutMs: 5_000, peerCredentialProvider: credentials,
      })
      expect(client.workerGeneration).toBe(7)
      expect(await client.request('runtime.probe', {})).toEqual({ method: 'runtime.probe', available: false })
      client.close()
    } finally {
      await server.close()
    }
  })

  test('keeps a connection usable for explicit fencing after a timed-out request responds late', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-executor-timeout-'))
    directories.push(directory)
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\proma-executor-${randomUUID()}` : join(directory, 'executor.sock')
    const credentials = async () => ({ uid: 1001 })
    const server = await startExecutorServer({
      socketPath, runtimeKind: 'pi', workerGeneration: 7, executorUid: 1001, expectedControlUid: 1001,
      unsafeDevSameUid: true, maxJsonLineBytes: 64 * 1024, peerCredentialProvider: credentials,
      handleRequest: async (request) => {
        if (request.method === 'session.create') await new Promise((resolve) => setTimeout(resolve, 25))
        return { method: request.method }
      },
    })
    try {
      const client = await connectExecutor({ socketPath, runtimeKind: 'pi', controlUid: 1001, unsafeDevSameUid: true, maxJsonLineBytes: 64 * 1024, handshakeTimeoutMs: 5_000, peerCredentialProvider: credentials })
      await expect(client.request('session.create', {}, 5)).rejects.toThrow('timeout')
      await new Promise((resolve) => setTimeout(resolve, 35))
      expect(await client.request('session.forceDispose', {}, 1_000)).toEqual({ method: 'session.forceDispose' })
      client.close()
    } finally { await server.close() }
  })

  test('routes bounded ordered events only to the matching long-lived turn', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'proma-executor-stream-'))
    directories.push(directory)
    const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\proma-executor-${randomUUID()}` : join(directory, 'executor.sock')
    const credentials = async () => ({ uid: 1001 })
    const server = await startExecutorServer({
      socketPath, runtimeKind: 'pi', workerGeneration: 7, executorUid: 1001, expectedControlUid: 1001,
      unsafeDevSameUid: true, maxJsonLineBytes: 64 * 1024, peerCredentialProvider: credentials,
      handleRequest: async (request, emit) => {
        if (request.method === 'turn.submit') {
          emit({ hostSessionId: 'session_1', turnId: 'turn_1', workerGeneration: 11, event: { type: 'assistant.delta', payload: { text: 'a' } } })
          emit({ hostSessionId: 'session_1', turnId: 'turn_1', workerGeneration: 11, event: { type: 'assistant.completed', payload: { text: 'a' } } })
        }
        return { status: 'completed' }
      },
    })
    try {
      const client = await connectExecutor({
        socketPath, runtimeKind: 'pi', controlUid: 1001, unsafeDevSameUid: true,
        maxJsonLineBytes: 64 * 1024, handshakeTimeoutMs: 5_000, peerCredentialProvider: credentials,
      })
      const events: string[] = []
      const result = await client.request('turn.submit', { hostSessionId: 'session_1', turnId: 'turn_1', workerGeneration: 11 }, {
        onEvent: (event) => events.push(String(event.event.type)),
      })
      expect(result).toEqual({ status: 'completed' })
      expect(events).toEqual(['assistant.delta', 'assistant.completed'])
      client.close()
    } finally {
      await server.close()
    }
  })
})
