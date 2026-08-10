import { createHash } from 'node:crypto'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { SessionStore } from '../sessions/session-store.js'
import { BlobStore, BlobStoreError } from './blob-store.js'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function fixture(options: { now?: () => number; maxAttachmentBytes?: number; maxTurnAttachmentBytes?: number; maxBlobDiskBytes?: number; maxSessionBlobBytes?: number; beforePinFsync?: (blobId: string) => void | Promise<void> } = {}) {
  const root = await mkdtemp(resolve(tmpdir(), 'proma-blob-store-'))
  const sessions = new SessionStore(root)
  const session = await sessions.create({ ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: 'native-a' })
  const blobs = new BlobStore(root, sessions, options)
  return { root, sessions, session, blobs }
}

describe('attachment blob transactions', () => {
  test('validates digest, metadata, ownership, TTL, and exact attachment descriptors', async () => {
    let now = 1_000
    const { session, blobs } = await fixture({ now: () => now })
    const bytes = Buffer.from('hello')
    const blob = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'note.txt', mimeType: 'text/plain', bytes, sha256: sha256(bytes) })
    await expect(blobs.pinTurn({ principalId: 'token-b', sessionId: session.hostSessionId, turnId: 'turn-a', attachments: [{ ...blob, kind: 'file' }] })).rejects.toBeInstanceOf(BlobStoreError)
    await expect(blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-a', attachments: [{ ...blob, kind: 'file', size: 99 }] })).rejects.toBeInstanceOf(BlobStoreError)
    now += 60 * 60 * 1000 + 1
    await expect(blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-a', attachments: [{ ...blob, kind: 'file' }] })).rejects.toMatchObject({ code: 'blob_expired' })
  })

  test('reclaims expired unpinned blobs before enforcing disk capacity', async () => {
    let now = 1_000
    const { session, blobs } = await fixture({ now: () => now, maxTurnAttachmentBytes: 100 })
    const firstBytes = Buffer.from('old')
    const first = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'old.txt', mimeType: 'text/plain', bytes: firstBytes, sha256: sha256(firstBytes) })
    now += 60 * 60 * 1000 + 1
    const nextBytes = Buffer.from('new')
    await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'new.txt', mimeType: 'text/plain', bytes: nextBytes, sha256: sha256(nextBytes) })
    expect((await readdir(blobs.paths(session.hostSessionId).blobs)).some((name) => name.startsWith(first.blobId))).toBe(false)
  })

  test('enforces one host-wide quota across multiple session attachment directories', async () => {
    const { sessions, blobs } = await fixture({ maxBlobDiskBytes: 8, maxSessionBlobBytes: 8 })
    const firstSession = (await sessions.listAllInternal())[0]!.meta.hostSessionId
    const second = await sessions.create({ ownerPrincipalId: 'token-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: 'native-b' })
    const firstBytes = Buffer.from('12345')
    await blobs.upload({ principalId: 'token-a', sessionId: firstSession, name: 'one.txt', mimeType: 'text/plain', bytes: firstBytes, sha256: sha256(firstBytes) })
    const secondBytes = Buffer.from('67890')
    await expect(blobs.upload({ principalId: 'token-a', sessionId: second.hostSessionId, name: 'two.txt', mimeType: 'text/plain', bytes: secondBytes, sha256: sha256(secondBytes) })).rejects.toMatchObject({ code: 'blob_capacity' })
  })

  test('pins all attachments atomically and rolls back staging locks on any failure', async () => {
    const { session, blobs } = await fixture({ maxTurnAttachmentBytes: 8 })
    const oneBytes = Buffer.from('12345')
    const twoBytes = Buffer.from('67890')
    const one = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'one.txt', mimeType: 'text/plain', bytes: oneBytes, sha256: sha256(oneBytes) })
    const two = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'two.txt', mimeType: 'text/plain', bytes: twoBytes, sha256: sha256(twoBytes) })
    await expect(blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-a', attachments: [{ ...one, kind: 'file' }, { ...two, kind: 'file' }] })).rejects.toMatchObject({ code: 'turn_attachments_too_large' })
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
    const pinned = await blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-b', attachments: [{ ...one, kind: 'file' }] })
    expect(pinned).toHaveLength(1)
    await blobs.releaseTurn(session.hostSessionId, 'turn-b')
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
  })

  test('durably rolls back the current pin when its write or fsync fault occurs', async () => {
    const { session, blobs } = await fixture({ beforePinFsync: () => { throw new Error('pin fsync failed') } })
    const bytes = Buffer.from('fault')
    const blob = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'fault.txt', mimeType: 'text/plain', bytes, sha256: sha256(bytes) })
    await expect(blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-fault', attachments: [{ ...blob, kind: 'file' }] })).rejects.toThrow('pin fsync failed')
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
  })

  test('cleans crash-orphaned pin transactions that never reached durable prepared', async () => {
    const { session, blobs } = await fixture()
    const bytes = Buffer.from('orphan')
    const blob = await blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'orphan.txt', mimeType: 'text/plain', bytes, sha256: sha256(bytes) })
    await blobs.pinTurn({ principalId: 'token-a', sessionId: session.hostSessionId, turnId: 'turn-orphan', attachments: [{ ...blob, kind: 'file' }] })
    await unlink(resolve(blobs.paths(session.hostSessionId).transactions, 'turn-orphan.json'))
    await blobs.reconcileSession(session.hostSessionId, new Set())
    expect((await readdir(blobs.paths(session.hostSessionId).pins)).filter((name) => name.endsWith('.pin'))).toEqual([])
    expect((await readdir(blobs.paths(session.hostSessionId).transactions)).filter((name) => name.endsWith('.json'))).toEqual([])
  })

  test('enforces per-file bytes and strict display metadata', async () => {
    const { session, blobs } = await fixture({ maxAttachmentBytes: 4 })
    const bytes = Buffer.from('12345')
    await expect(blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: 'note.txt', mimeType: 'text/plain', bytes, sha256: sha256(bytes) })).rejects.toMatchObject({ code: 'blob_too_large' })
    await expect(blobs.upload({ principalId: 'token-a', sessionId: session.hostSessionId, name: '../bad.txt', mimeType: 'text/plain', bytes: Buffer.from('x'), sha256: sha256(Buffer.from('x')) })).rejects.toMatchObject({ code: 'invalid_blob_metadata' })
  })
})
