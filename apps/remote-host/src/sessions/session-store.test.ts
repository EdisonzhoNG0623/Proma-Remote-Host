import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { SessionStore, SessionStoreCorruptionError, type TurnStateWalRecord } from './session-store.js'

async function createStore() {
  const root = await mkdtemp(resolve(tmpdir(), 'proma-session-store-'))
  const store = new SessionStore(root)
  const session = await store.create({
    ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk',
    nativeSessionRef: '/runtime/private/native-session',
  })
  return { root, store, session }
}

const acceptedRecord = (turnId = 'turn-a'): TurnStateWalRecord => ({
  schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.state', turnId,
  clientTurnId: 'client-a', requestDigest: 'a'.repeat(64), state: 'accepted', recordedAt: new Date().toISOString(),
})

describe('canonical session store', () => {
  test('keeps native identity private while listing only the authenticated principal records', async () => {
    const { root, store, session } = await createStore()
    expect(await store.list('token-a')).toEqual([expect.objectContaining({ hostSessionId: session.hostSessionId, projectId: 'prj_alpha' })])
    expect(await store.list('token-b')).toEqual([])
    expect(JSON.stringify(await store.getPublic(session.hostSessionId, 'token-a'))).not.toContain('native-session')
    const runtimeBytes = await readFile(resolve(root, 'sessions', session.hostSessionId, 'runtime.json'), 'utf8')
    expect(runtimeBytes).toContain('native-session')
  })

  test('truncates only a torn final frame and fails closed for complete middle corruption', async () => {
    const { store, session } = await createStore()
    const prepared = (turnId: string, clientTurnId: string): import('./session-store.js').TurnPreparedWalRecord => ({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.prepared', turnId, clientTurnId, requestDigest: 'a'.repeat(64), text: 'hello', attachments: [], recordedAt: new Date().toISOString() })
    await store.append(session.hostSessionId, prepared('turn-a', 'client-a'))
    await store.append(session.hostSessionId, prepared('turn-b', 'client-b'))
    await store.append(session.hostSessionId, prepared('turn-c', 'client-c'))
    const walPath = store.paths(session.hostSessionId).wal
    const withThird = await readFile(walPath)
    await writeFile(walPath, withThird.subarray(0, withThird.length - 10))
    expect((await store.readWal(session.hostSessionId)).filter((record) => 'turnId' in record).map((record) => record.turnId)).toEqual(['turn-a', 'turn-b'])
    const valid = await readFile(walPath)
    const corrupted = Buffer.from(valid)
    corrupted[4] = corrupted[4]! ^ 1
    await writeFile(walPath, corrupted)
    await expect(store.readWal(session.hostSessionId)).rejects.toBeInstanceOf(SessionStoreCorruptionError)
  })

  test('rolls back each turn WAL durability point when fsync fails', async () => {
    const markers = ['prepared', 'accepted', 'dispatching', 'started', 'completed', 'unknown'] as const
    for (const marker of markers) {
      const { root, session } = await createStore()
      const store = new SessionStore(root, { beforeWalFsync: () => { throw new Error(`disk full at ${marker}`) } })
      const record: import('./session-store.js').SessionWalRecord = marker === 'prepared'
        ? { schemaVersion: 1, minReaderVersion: '0.1.0', type: 'turn.prepared', turnId: 'turn-a', clientTurnId: 'client-a', requestDigest: 'a'.repeat(64), text: 'hello', attachments: [], recordedAt: new Date().toISOString() }
        : { ...acceptedRecord(), state: marker }
      await expect(store.append(session.hostSessionId, record)).rejects.toThrow(`disk full at ${marker}`)
      expect(await store.readWal(session.hostSessionId)).toEqual([])
    }
  })

  test('fails closed for checksum-valid but semantically impossible WAL transitions', async () => {
    const { store, session } = await createStore()
    await store.append(session.hostSessionId, acceptedRecord())
    await expect(store.readWal(session.hostSessionId)).rejects.toBeInstanceOf(SessionStoreCorruptionError)
  })

  test('recovers a corrupt snapshot from its validated backup and fails closed when both copies are corrupt', async () => {
    const { store, session } = await createStore()
    const response = { snapshot: SessionStore.emptySnapshot(session), tailCursor: 'cursor-a' }
    await store.writeSnapshot(session.hostSessionId, response)
    await store.writeSnapshot(session.hostSessionId, { ...response, tailCursor: 'cursor-b' })
    const paths = store.paths(session.hostSessionId)
    await writeFile(paths.snapshot, '{corrupt')
    expect((await store.readSnapshot(session.hostSessionId))?.tailCursor).toBe('cursor-a')
    await writeFile(paths.snapshotBackup, '{also-corrupt')
    await expect(store.readSnapshot(session.hostSessionId)).rejects.toBeInstanceOf(SessionStoreCorruptionError)
  })

  test('fails closed when a future persistent schema is seen', async () => {
    const { store, session } = await createStore()
    await store.updateState(session.hostSessionId, 'idle')
    const path = store.paths(session.hostSessionId).meta
    const value = JSON.parse(await readFile(path, 'utf8'))
    value.schemaVersion = 999
    await writeFile(path, JSON.stringify(value))
    await expect(store.getPublic(session.hostSessionId, 'token-a')).rejects.toBeInstanceOf(SessionStoreCorruptionError)

    const response = { snapshot: SessionStore.emptySnapshot(session), tailCursor: 'cursor-a' }
    await store.writeSnapshot(session.hostSessionId, response)
    const snapshotPath = store.paths(session.hostSessionId).snapshot
    const futureSnapshot = JSON.parse(await readFile(snapshotPath, 'utf8'))
    futureSnapshot.schemaVersion = 999
    await writeFile(snapshotPath, JSON.stringify(futureSnapshot))
    await expect(store.writeSnapshot(session.hostSessionId, response)).rejects.toBeInstanceOf(SessionStoreCorruptionError)
    expect(JSON.parse(await readFile(snapshotPath, 'utf8')).schemaVersion).toBe(999)
  })
})
