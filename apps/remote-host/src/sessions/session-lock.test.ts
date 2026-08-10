import { describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { SessionLockConflictError, SessionLockManager } from './session-lock.js'

async function temporaryDirectory(): Promise<string> {
  return mkdtemp(resolve(tmpdir(), 'proma-session-lock-'))
}

describe('native session writer lock', () => {
  test('keys locks by canonical native identity without exposing the identity in the path', async () => {
    const root = await temporaryDirectory()
    const manager = new SessionLockManager(root, { processAlive: async () => true })
    const identity = { runtimeKind: 'pi' as const, nativeSessionRef: '/private/runtime/session.jsonl' }
    const first = await manager.acquire(identity)
    await expect(manager.acquire(identity)).rejects.toBeInstanceOf(SessionLockConflictError)
    expect(first.path).not.toContain('private')
    expect(first.path).not.toContain('session.jsonl')
    await first.release()
    const second = await manager.acquire(identity)
    await second.release()
  })

  test('keeps a failed release retryable without dropping the canonical lock', async () => {
    const root = await temporaryDirectory()
    let attempts = 0
    const manager = new SessionLockManager(root, { beforeReleaseRename: () => { attempts += 1; if (attempts === 1) throw new Error('transient release failure') } })
    const identity = { runtimeKind: 'pi' as const, nativeSessionRef: 'native-release-retry' }
    const lock = await manager.acquire(identity)
    await expect(lock.release()).rejects.toThrow('transient release failure')
    await expect(new SessionLockManager(root).acquire(identity)).rejects.toBeInstanceOf(SessionLockConflictError)
    await lock.release()
    const next = await new SessionLockManager(root).acquire(identity)
    await next.release()
  })

  test('recovers a crash-incomplete lock directory only after its grace period', async () => {
    const root = await temporaryDirectory()
    const manager = new SessionLockManager(root, { processAlive: async () => false, incompleteGraceMs: 0 })
    const identity = { runtimeKind: 'pi' as const, nativeSessionRef: 'native-incomplete' }
    await mkdir(manager.lockPath(identity), { recursive: true })
    const lock = await manager.acquire(identity)
    expect(typeof JSON.parse(await readFile(resolve(lock.path, 'owner.json'), 'utf8')).nonce).toBe('string')
    await lock.release()
  })

  test('recovers a crash-torn owner record after its grace period', async () => {
    const root = await temporaryDirectory()
    const manager = new SessionLockManager(root, { processAlive: async () => true, incompleteGraceMs: 0 })
    const identity = { runtimeKind: 'claude-code' as const, nativeSessionRef: 'native-torn-owner' }
    const lockPath = manager.lockPath(identity)
    await mkdir(lockPath, { recursive: true })
    await writeFile(resolve(lockPath, 'owner.json'), '{torn')
    const lock = await manager.acquire(identity)
    expect(typeof JSON.parse(await readFile(resolve(lock.path, 'owner.json'), 'utf8')).nonce).toBe('string')
    await lock.release()
  })

  test('atomically quarantines a stale owner before taking the lock', async () => {
    const root = await temporaryDirectory()
    const manager = new SessionLockManager(root, { processAlive: async () => false })
    const identity = { runtimeKind: 'codex' as const, nativeSessionRef: 'thread-secret' }
    const lockPath = manager.lockPath(identity)
    await mkdir(lockPath, { recursive: true })
    await writeFile(resolve(lockPath, 'owner.json'), JSON.stringify({ version: 1, pid: 999999, processStart: 'old', nonce: 'stale-owner' }))
    const lock = await manager.acquire(identity)
    expect(JSON.parse(await readFile(resolve(lock.path, 'owner.json'), 'utf8')).nonce).not.toBe('stale-owner')
    await lock.release()
  })
})
