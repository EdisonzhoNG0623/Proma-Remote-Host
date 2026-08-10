import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { RemoteTurnAttachment } from '@proma/remote-host-protocol'
import { readAtomicJson, writeAtomicJson } from '../config/atomic-json-store.js'
import type { SessionStore } from '../sessions/session-store.js'

const DEFAULT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
const DEFAULT_MAX_TURN_ATTACHMENT_BYTES = 40 * 1024 * 1024
const DEFAULT_MAX_BLOB_DISK_BYTES = 2 * 1024 * 1024 * 1024
const DEFAULT_MAX_SESSION_BLOB_BYTES = 512 * 1024 * 1024
const MAXIMUM_HOST_BLOBS = 10_000
const DEFAULT_TTL_MS = 60 * 60 * 1000
const MAXIMUM_BLOBS_PER_SESSION = 1_000
const BLOB_ID = /^blob_[A-Za-z0-9_-]{22}$/

interface BlobMetadata {
  schemaVersion: 1
  minReaderVersion: '0.1.0'
  blobId: string
  sessionId: string
  ownerPrincipalId: string
  name: string
  mimeType: string
  size: number
  sha256: string
  createdAt: string
  expiresAt: string
}

interface PinTransaction {
  schemaVersion: 1
  minReaderVersion: '0.1.0'
  sessionId: string
  turnId: string
  blobIds: string[]
  createdAt: string
}

export interface UploadedBlob {
  blobId: string
  name: string
  mimeType: string
  size: number
  sha256: string
  expiresAt: string
}

export interface PinnedAttachment extends RemoteTurnAttachment {
  path: string
}

export class BlobStoreError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message)
    this.name = 'BlobStoreError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateBlobMetadata(value: unknown): BlobMetadata {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.minReaderVersion !== '0.1.0' || typeof value.blobId !== 'string' || !BLOB_ID.test(value.blobId) || typeof value.sessionId !== 'string' || typeof value.ownerPrincipalId !== 'string' || typeof value.name !== 'string' || typeof value.mimeType !== 'string' || !Number.isSafeInteger(value.size) || Number(value.size) < 0 || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) || typeof value.createdAt !== 'string' || typeof value.expiresAt !== 'string') throw new Error('Invalid blob metadata')
  return value as unknown as BlobMetadata
}

function validatePinTransaction(value: unknown): PinTransaction {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.minReaderVersion !== '0.1.0' || typeof value.sessionId !== 'string' || typeof value.turnId !== 'string' || !Array.isArray(value.blobIds) || !value.blobIds.every((id) => typeof id === 'string' && BLOB_ID.test(id)) || typeof value.createdAt !== 'string') throw new Error('Invalid pin transaction')
  return value as unknown as PinTransaction
}

function wellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(index + 1); if (next < 0xdc00 || next > 0xdfff) return false; index += 1 }
    else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

function validName(name: string): boolean {
  return wellFormed(name) && Buffer.byteLength(name, 'utf8') <= 255 && name.length > 0 && name !== '.' && name !== '..' && !/[\\/\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name)
}

function validMimeType(mimeType: string): boolean {
  return mimeType.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/.test(mimeType)
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new BlobStoreError('unsafe_blob_store', 500, 'Unsafe blob directory')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new BlobStoreError('unsafe_blob_store', 500, 'Blob directory owner mismatch')
  await chmod(path, 0o700)
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try { await handle.sync() } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  } finally { await handle.close() }
}

export class BlobStore {
  private operationChain = Promise.resolve()
  private readonly maxAttachmentBytes: number
  private readonly maxTurnAttachmentBytes: number
  private readonly maxBlobDiskBytes: number
  private readonly maxSessionBlobBytes: number
  private readonly ttlMs: number
  private readonly nowMs: () => number

  constructor(private readonly stateDirectory: string, private readonly sessions: Pick<SessionStore, 'getInternal' | 'listAllInternal'>, private readonly options: { now?: () => number; maxAttachmentBytes?: number; maxTurnAttachmentBytes?: number; maxBlobDiskBytes?: number; maxSessionBlobBytes?: number; ttlMs?: number; beforePinFsync?: (blobId: string) => void | Promise<void> } = {}) {
    this.nowMs = options.now ?? Date.now
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
    this.maxTurnAttachmentBytes = options.maxTurnAttachmentBytes ?? DEFAULT_MAX_TURN_ATTACHMENT_BYTES
    this.maxBlobDiskBytes = options.maxBlobDiskBytes ?? DEFAULT_MAX_BLOB_DISK_BYTES
    this.maxSessionBlobBytes = options.maxSessionBlobBytes ?? DEFAULT_MAX_SESSION_BLOB_BYTES
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
  }

  paths(sessionId: string) {
    const root = resolve(this.stateDirectory, 'sessions', sessionId, 'attachments')
    return { root, blobs: resolve(root, 'blobs'), pins: resolve(root, 'pins'), transactions: resolve(root, 'transactions') }
  }

  private blobPaths(sessionId: string, blobId: string) {
    if (!BLOB_ID.test(blobId)) throw new BlobStoreError('blob_not_found', 404, 'Blob not found')
    const paths = this.paths(sessionId)
    return {
      data: resolve(paths.blobs, `${blobId}.blob`), meta: resolve(paths.blobs, `${blobId}.json`), metaBackup: resolve(paths.blobs, `${blobId}.json.bak`),
      pin: resolve(paths.pins, `${blobId}.pin`),
    }
  }

  private async initialize(sessionId: string): Promise<void> {
    const paths = this.paths(sessionId)
    await ensureDirectory(paths.root); await ensureDirectory(paths.blobs); await ensureDirectory(paths.pins); await ensureDirectory(paths.transactions)
  }

  private async cleanupExpired(sessionId: string): Promise<void> {
    const paths = this.paths(sessionId)
    const entries = await readdir(paths.blobs)
    if (entries.length > MAXIMUM_BLOBS_PER_SESSION * 4) throw new BlobStoreError('blob_capacity', 507, 'Attachment storage entry limit exceeded')
    const metadataIds = new Set<string>()
    for (const name of entries) {
      if (name.startsWith('.tmp-')) { await unlink(resolve(paths.blobs, name)).catch(() => undefined); continue }
      const match = /^(blob_[A-Za-z0-9_-]{22})\.json$/.exec(name)
      if (!match) continue
      const blobId = match[1]!
      metadataIds.add(blobId)
      const blobPaths = this.blobPaths(sessionId, blobId)
      const stored = await readAtomicJson(blobPaths.meta, blobPaths.metaBackup, validateBlobMetadata).catch((error) => { throw new BlobStoreError('blob_corrupt', 500, error instanceof Error ? error.message : 'Blob metadata is corrupt') })
      if (!stored || Date.parse(stored.value.expiresAt) > this.nowMs()) continue
      const pinned = await lstat(blobPaths.pin).then(() => true, () => false)
      if (!pinned) {
        await unlink(blobPaths.data).catch(() => undefined); await unlink(blobPaths.meta).catch(() => undefined); await unlink(blobPaths.metaBackup).catch(() => undefined)
      }
    }
    for (const name of entries) {
      const match = /^(blob_[A-Za-z0-9_-]{22})\.blob$/.exec(name)
      if (!match || metadataIds.has(match[1]!)) continue
      const blobPaths = this.blobPaths(sessionId, match[1]!)
      const pinned = await lstat(blobPaths.pin).then(() => true, () => false)
      if (!pinned) await unlink(blobPaths.data).catch(() => undefined)
    }
    await syncDirectory(paths.blobs)
  }

  private async calculateHostUsage(currentSessionId: string): Promise<{ hostBytes: number; sessionBytes: number; sessionBlobs: number }> {
    let hostBytes = 0
    let sessionBytes = 0
    let sessionBlobs = 0
    let hostBlobs = 0
    for (const record of await this.sessions.listAllInternal()) {
      const sessionId = record.meta.hostSessionId
      await this.initialize(sessionId)
      await this.cleanupExpired(sessionId)
      const entries = await readdir(this.paths(sessionId).blobs)
      for (const name of entries) {
        if (!name.endsWith('.blob')) continue
        hostBlobs += 1
        if (hostBlobs > MAXIMUM_HOST_BLOBS) throw new BlobStoreError('blob_capacity', 507, 'Host attachment count quota exceeded')
        const size = (await stat(resolve(this.paths(sessionId).blobs, name))).size
        hostBytes += size
        if (sessionId === currentSessionId) { sessionBytes += size; sessionBlobs += 1 }
      }
    }
    return { hostBytes, sessionBytes, sessionBlobs }
  }

  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation)
    this.operationChain = result.then(() => undefined, () => undefined)
    return result
  }

  async upload(input: { principalId: string; sessionId: string; name: string; mimeType: string; bytes: Uint8Array; sha256: string }): Promise<UploadedBlob> {
    return this.serialized(async () => {
      await this.sessions.getInternal(input.sessionId, input.principalId).catch(() => { throw new BlobStoreError('session_not_found', 404, 'Session not found') })
      if (!validName(input.name) || !validMimeType(input.mimeType)) throw new BlobStoreError('invalid_blob_metadata', 400, 'Invalid attachment metadata')
      const bytes = Buffer.from(input.bytes)
      if (bytes.length > this.maxAttachmentBytes) throw new BlobStoreError('blob_too_large', 413, 'Attachment exceeds per-file limit')
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (!/^[a-f0-9]{64}$/.test(input.sha256) || digest !== input.sha256) throw new BlobStoreError('blob_digest_mismatch', 400, 'Attachment digest mismatch')
      await this.initialize(input.sessionId)
      const rootPaths = this.paths(input.sessionId)
      const usage = await this.calculateHostUsage(input.sessionId)
      if (usage.sessionBlobs >= MAXIMUM_BLOBS_PER_SESSION) throw new BlobStoreError('blob_capacity', 507, 'Session attachment count quota exceeded')
      if (usage.sessionBytes + bytes.length > this.maxSessionBlobBytes) throw new BlobStoreError('blob_capacity', 507, 'Session attachment disk quota exceeded')
      if (usage.hostBytes + bytes.length > this.maxBlobDiskBytes) throw new BlobStoreError('blob_capacity', 507, 'Host attachment disk quota exceeded')
      const blobId = `blob_${randomBytes(16).toString('base64url')}`
      const paths = this.blobPaths(input.sessionId, blobId)
      const temporary = resolve(rootPaths.blobs, `.tmp-${randomUUID()}`)
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(bytes); await handle.sync() } catch (error) { await handle.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); throw error }
      await handle.close()
      const createdAt = new Date(this.nowMs()).toISOString()
      const expiresAt = new Date(this.nowMs() + this.ttlMs).toISOString()
      const metadata: BlobMetadata = { schemaVersion: 1, minReaderVersion: '0.1.0', blobId, sessionId: input.sessionId, ownerPrincipalId: input.principalId, name: input.name, mimeType: input.mimeType, size: bytes.length, sha256: digest, createdAt, expiresAt }
      try {
        await rename(temporary, paths.data)
        await writeAtomicJson(paths.meta, paths.metaBackup, metadata, validateBlobMetadata)
        await syncDirectory(rootPaths.blobs)
      } catch (error) { await unlink(temporary).catch(() => undefined); await unlink(paths.data).catch(() => undefined); throw error }
      return { blobId, name: input.name, mimeType: input.mimeType, size: bytes.length, sha256: digest, expiresAt }
    })
  }

  async pinTurn(input: { principalId: string; sessionId: string; turnId: string; attachments: RemoteTurnAttachment[] }): Promise<PinnedAttachment[]> {
    return this.serialized(async () => {
      await this.sessions.getInternal(input.sessionId, input.principalId).catch(() => { throw new BlobStoreError('session_not_found', 404, 'Session not found') })
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(input.turnId)) throw new BlobStoreError('invalid_turn', 400, 'Invalid turn identity')
      if (input.attachments.length > 100) throw new BlobStoreError('too_many_attachments', 413, 'Too many attachments')
      await this.initialize(input.sessionId)
      const seen = new Set<string>()
      const validated: Array<{ descriptor: RemoteTurnAttachment; metadata: BlobMetadata; path: string; pin: string }> = []
      let total = 0
      for (const descriptor of input.attachments) {
        if (seen.has(descriptor.blobId)) throw new BlobStoreError('duplicate_blob', 409, 'Blob appears more than once')
        seen.add(descriptor.blobId)
        const paths = this.blobPaths(input.sessionId, descriptor.blobId)
        const stored = await readAtomicJson(paths.meta, paths.metaBackup, validateBlobMetadata).catch((error) => { throw new BlobStoreError('blob_corrupt', 500, error instanceof Error ? error.message : 'Blob metadata is corrupt') })
        if (!stored || stored.value.sessionId !== input.sessionId || stored.value.ownerPrincipalId !== input.principalId) throw new BlobStoreError('blob_not_found', 404, 'Blob not found')
        const metadata = stored.value
        if (Date.parse(metadata.expiresAt) <= this.nowMs()) throw new BlobStoreError('blob_expired', 409, 'Blob expired')
        if (descriptor.name !== metadata.name || descriptor.mimeType !== metadata.mimeType || descriptor.size !== metadata.size || descriptor.sha256 !== metadata.sha256 || (descriptor.kind !== 'file' && descriptor.kind !== 'image')) throw new BlobStoreError('blob_metadata_mismatch', 409, 'Blob descriptor mismatch')
        const info = await lstat(paths.data).catch(() => null)
        if (!info || info.isSymbolicLink() || !info.isFile() || info.size !== metadata.size) throw new BlobStoreError('blob_corrupt', 500, 'Blob storage mismatch')
        const digest = createHash('sha256').update(await readFile(paths.data)).digest('hex')
        if (digest !== metadata.sha256) throw new BlobStoreError('blob_corrupt', 500, 'Blob digest mismatch')
        total += metadata.size
        if (total > this.maxTurnAttachmentBytes) throw new BlobStoreError('turn_attachments_too_large', 413, 'Turn attachments exceed aggregate limit')
        validated.push({ descriptor, metadata, path: paths.data, pin: paths.pin })
      }
      const createdPins: string[] = []
      const transactionPaths = this.paths(input.sessionId)
      const transaction = resolve(transactionPaths.transactions, `${input.turnId}.json`)
      const transactionBackup = `${transaction}.bak`
      try {
        for (const item of validated) {
          const handle = await open(item.pin, 'wx', 0o600)
          createdPins.push(item.pin)
          try { await handle.writeFile(`${JSON.stringify({ version: 1, turnId: input.turnId, blobId: item.metadata.blobId })}\n`); await this.options.beforePinFsync?.(item.metadata.blobId); await handle.sync() } finally { await handle.close() }
        }
        const manifest: PinTransaction = { schemaVersion: 1, minReaderVersion: '0.1.0', sessionId: input.sessionId, turnId: input.turnId, blobIds: validated.map((item) => item.metadata.blobId), createdAt: new Date(this.nowMs()).toISOString() }
        await writeAtomicJson(transaction, transactionBackup, manifest, validatePinTransaction)
        await syncDirectory(transactionPaths.pins)
      } catch (error) {
        const cleanupErrors: unknown[] = []
        for (const pin of createdPins) await unlink(pin).catch((cleanupError) => { if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(cleanupError) })
        await unlink(transaction).catch((cleanupError) => { if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(cleanupError) })
        await unlink(transactionBackup).catch((cleanupError) => { if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') cleanupErrors.push(cleanupError) })
        await syncDirectory(transactionPaths.pins).catch((cleanupError) => cleanupErrors.push(cleanupError))
        await syncDirectory(transactionPaths.transactions).catch((cleanupError) => cleanupErrors.push(cleanupError))
        if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Attachment pin rollback was not durable')
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BlobStoreError('blob_already_pinned', 409, 'Blob is already pinned by another turn')
        throw error
      }
      return validated.map(({ descriptor, path }) => ({ ...descriptor, path }))
    })
  }

  private async releaseTransaction(sessionId: string, turnId: string): Promise<void> {
    const paths = this.paths(sessionId)
    const transaction = resolve(paths.transactions, `${turnId}.json`)
    const backup = `${transaction}.bak`
    const stored = await readAtomicJson(transaction, backup, validatePinTransaction)
    if (!stored) return
    for (const blobId of stored.value.blobIds) await unlink(this.blobPaths(sessionId, blobId).pin).catch(() => undefined)
    await unlink(transaction).catch(() => undefined); await unlink(backup).catch(() => undefined)
  }

  async releaseTurn(sessionId: string, turnId: string): Promise<void> {
    await this.serialized(async () => {
      await this.initialize(sessionId)
      await this.releaseTransaction(sessionId, turnId)
      const paths = this.paths(sessionId)
      await syncDirectory(paths.pins); await syncDirectory(paths.transactions)
    })
  }

  async reconcileSession(sessionId: string, referencedTurnIds: ReadonlySet<string>): Promise<void> {
    await this.serialized(async () => {
      await this.initialize(sessionId)
      const paths = this.paths(sessionId)
      const entries = await readdir(paths.transactions)
      if (entries.length > 2_000) throw new BlobStoreError('blob_capacity', 507, 'Attachment transaction capacity exceeded')
      const retainedBlobIds = new Set<string>()
      for (const name of entries) {
        if (name.endsWith('.bak')) continue
        const match = /^([A-Za-z0-9_-]{1,200})\.json$/.exec(name)
        if (!match) throw new BlobStoreError('unsafe_blob_store', 500, 'Unexpected attachment transaction entry')
        const turnId = match[1]!
        if (!referencedTurnIds.has(turnId)) { await this.releaseTransaction(sessionId, turnId); continue }
        const transaction = resolve(paths.transactions, name)
        const stored = await readAtomicJson(transaction, `${transaction}.bak`, validatePinTransaction)
        if (!stored) throw new BlobStoreError('blob_corrupt', 500, 'Missing attachment transaction')
        for (const blobId of stored.value.blobIds) retainedBlobIds.add(blobId)
      }
      const pinEntries = await readdir(paths.pins)
      if (pinEntries.length > MAXIMUM_BLOBS_PER_SESSION) throw new BlobStoreError('blob_capacity', 507, 'Attachment pin capacity exceeded')
      for (const name of pinEntries) {
        const match = /^(blob_[A-Za-z0-9_-]{22})\.pin$/.exec(name)
        if (!match) throw new BlobStoreError('unsafe_blob_store', 500, 'Unexpected attachment pin entry')
        if (!retainedBlobIds.has(match[1]!)) await unlink(resolve(paths.pins, name))
      }
      await syncDirectory(paths.pins); await syncDirectory(paths.transactions)
    })
  }
}
