import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import type {
  RemoteAdapterMode,
  RemoteInteractionRequest,
  RemoteInteractionResponse,
  RemoteRuntimeKind,
  RemoteSessionSnapshot,
  RemoteSnapshotItem,
  RemoteSnapshotResponse,
  RemoteTurnAttachment,
  RemoteTurnStatus,
} from '@proma/remote-host-protocol'
import { decodeRemoteInteractionRequest, decodeRemoteInteractionResponse, decodeRemoteSnapshotResponse, decodeRemoteTurnRequest, decodeRemoteTurnStatus } from '@proma/remote-host-protocol'
import { readAtomicJson, writeAtomicJson } from '../config/atomic-json-store.js'

const PERSISTENCE_SCHEMA_VERSION = 1 as const
const MIN_READER_VERSION = '0.1.0' as const
const MAXIMUM_SESSIONS = 1_000
const MAXIMUM_WAL_BYTES = 64 * 1024 * 1024
const MAXIMUM_WAL_RECORD_BYTES = 4 * 1024 * 1024
const FRAME_MAGIC = Buffer.from('PRW1', 'ascii')
const FRAME_PREFIX_BYTES = 12
const FRAME_HEADER_BYTES = FRAME_PREFIX_BYTES + 32 + 32
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export type PublicSessionState = 'idle' | 'active' | 'unknown'

export interface PublicSessionRecord {
  hostSessionId: string
  projectId: string
  runtimeKind: RemoteRuntimeKind
  adapterMode: RemoteAdapterMode
  state: PublicSessionState
  createdAt: string
  updatedAt: string
}

interface SessionMeta extends PublicSessionRecord {
  schemaVersion: 1
  minReaderVersion: string
  ownerPrincipalId: string
}

interface SessionRuntime {
  schemaVersion: 1
  minReaderVersion: string
  nativeSessionRef: string
  workerGeneration: number
}

interface StoredSnapshot {
  schemaVersion: 1
  minReaderVersion: string
  response: RemoteSnapshotResponse
}

interface WalBase {
  schemaVersion: 1
  minReaderVersion: string
  recordedAt: string
}

export interface TurnPreparedWalRecord extends WalBase {
  type: 'turn.prepared'
  turnId: string
  clientTurnId: string
  requestDigest: string
  text: string
  attachments: RemoteTurnAttachment[]
}

export interface TurnStateWalRecord extends WalBase {
  type: 'turn.state'
  turnId: string
  clientTurnId: string
  requestDigest: string
  state: RemoteTurnStatus['state']
  error?: RemoteTurnStatus['error']
}

export interface TimelineFinalWalRecord extends WalBase {
  type: 'timeline.final'
  turnId: string
  item: RemoteSnapshotItem
}

export interface InteractionRequestedWalRecord extends WalBase {
  type: 'interaction.requested'
  runtimeRequestId: string
  request: RemoteInteractionRequest
}

export interface InteractionResponsePreparedWalRecord extends WalBase {
  type: 'interaction.response_prepared'
  response: RemoteInteractionResponse
}

export interface InteractionResolvedWalRecord extends WalBase {
  type: 'interaction.resolved'
  response: RemoteInteractionResponse
}

export type SessionWalRecord = TurnPreparedWalRecord | TurnStateWalRecord | TimelineFinalWalRecord | InteractionRequestedWalRecord | InteractionResponsePreparedWalRecord | InteractionResolvedWalRecord

export interface InternalSessionRecord {
  meta: SessionMeta
  runtime: SessionRuntime
}

export interface CreateStoredSessionInput {
  hostSessionId?: string
  ownerPrincipalId: string
  projectId: string
  runtimeKind: RemoteRuntimeKind
  adapterMode: RemoteAdapterMode
  nativeSessionRef: string
  workerGeneration?: number
}

export interface SessionPaths {
  directory: string
  meta: string
  metaBackup: string
  runtime: string
  runtimeBackup: string
  snapshot: string
  snapshotBackup: string
  wal: string
  attachments: string
}

export class SessionStoreCorruptionError extends Error {
  readonly code = 'session_store_corrupt'
  constructor(message: string, cause?: unknown) {
    super(message, { cause })
    this.name = 'SessionStoreCorruptionError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertString(value: unknown, name: string, maximum = 16_384): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maximum) throw new Error(`Invalid ${name}`)
}

function assertSha256(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid SHA-256')
}

function validateRuntimeKind(value: unknown): RemoteRuntimeKind {
  if (value !== 'pi' && value !== 'claude-code' && value !== 'codex') throw new Error('Invalid runtime kind')
  return value
}

function validateAdapterMode(value: unknown): RemoteAdapterMode {
  if (value !== 'pi-sdk' && value !== 'claude-agent-sdk' && value !== 'codex-app-server') throw new Error('Invalid adapter mode')
  return value
}

function assertVersion(value: Record<string, unknown>): asserts value is Record<string, unknown> & { schemaVersion: 1; minReaderVersion: string } {
  if (value.schemaVersion !== PERSISTENCE_SCHEMA_VERSION || typeof value.minReaderVersion !== 'string') throw new Error('Unsupported persistent schema')
}

function validateMeta(value: unknown): SessionMeta {
  if (!isRecord(value)) throw new Error('Invalid session metadata')
  assertVersion(value)
  assertString(value.hostSessionId, 'hostSessionId', 200)
  if (!SESSION_ID_PATTERN.test(value.hostSessionId)) throw new Error('Invalid hostSessionId')
  assertString(value.ownerPrincipalId, 'ownerPrincipalId', 200)
  assertString(value.projectId, 'projectId', 200)
  assertString(value.createdAt, 'createdAt', 64)
  assertString(value.updatedAt, 'updatedAt', 64)
  if (value.state !== 'idle' && value.state !== 'active' && value.state !== 'unknown') throw new Error('Invalid session state')
  const runtimeKind = validateRuntimeKind(value.runtimeKind)
  const adapterMode = validateAdapterMode(value.adapterMode)
  const expectedMode: RemoteAdapterMode = runtimeKind === 'pi' ? 'pi-sdk' : runtimeKind === 'claude-code' ? 'claude-agent-sdk' : 'codex-app-server'
  if (adapterMode !== expectedMode) throw new Error('Runtime adapter mode mismatch')
  return {
    schemaVersion: 1, minReaderVersion: value.minReaderVersion, hostSessionId: value.hostSessionId,
    ownerPrincipalId: value.ownerPrincipalId, projectId: value.projectId,
    runtimeKind, adapterMode,
    state: value.state, createdAt: value.createdAt, updatedAt: value.updatedAt,
  }
}

function validateRuntime(value: unknown): SessionRuntime {
  if (!isRecord(value)) throw new Error('Invalid session runtime')
  assertVersion(value)
  assertString(value.nativeSessionRef, 'nativeSessionRef')
  if (!Number.isSafeInteger(value.workerGeneration) || Number(value.workerGeneration) < 0) throw new Error('Invalid workerGeneration')
  return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, nativeSessionRef: value.nativeSessionRef, workerGeneration: Number(value.workerGeneration) }
}

function validateSnapshot(value: unknown): StoredSnapshot {
  if (!isRecord(value)) throw new Error('Invalid stored snapshot')
  assertVersion(value)
  return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, response: decodeRemoteSnapshotResponse(value.response) }
}

function validateWalRecord(value: unknown): SessionWalRecord {
  if (!isRecord(value)) throw new Error('Invalid WAL record')
  assertVersion(value)
  assertString(value.recordedAt, 'recordedAt', 64)
  if (value.type === 'turn.prepared') {
    assertString(value.turnId, 'turnId', 200)
    const request = decodeRemoteTurnRequest({ clientTurnId: value.clientTurnId, requestDigest: value.requestDigest, text: value.text, attachments: value.attachments })
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'turn.prepared', turnId: value.turnId, ...request, recordedAt: value.recordedAt }
  }
  if (value.type === 'turn.state') {
    const status = decodeRemoteTurnStatus({ clientTurnId: value.clientTurnId, turnId: value.turnId, state: value.state, requestDigest: value.requestDigest, updatedAt: value.recordedAt, ...(value.error === undefined ? {} : { error: value.error }) })
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'turn.state', turnId: status.turnId, clientTurnId: status.clientTurnId, requestDigest: status.requestDigest, state: status.state, ...(status.error === undefined ? {} : { error: status.error }), recordedAt: value.recordedAt }
  }
  if (value.type === 'timeline.final') {
    assertString(value.turnId, 'turnId', 200)
    const item = decodeRemoteSnapshotResponse({ snapshot: { schemaVersion: 1, minReaderVersion: MIN_READER_VERSION, sessionId: 'validation', runtimeKind: 'pi', projectId: 'validation', items: [value.item], pendingInteractions: [], turns: [], updatedAt: value.recordedAt }, tailCursor: 'validation' }).snapshot.items[0]
    if (!item) throw new Error('Invalid final timeline item')
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'timeline.final', turnId: value.turnId, item, recordedAt: value.recordedAt }
  }
  if (value.type === 'interaction.requested') {
    assertString(value.runtimeRequestId, 'runtimeRequestId')
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'interaction.requested', runtimeRequestId: value.runtimeRequestId, request: decodeRemoteInteractionRequest(value.request), recordedAt: value.recordedAt }
  }
  if (value.type === 'interaction.response_prepared') {
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'interaction.response_prepared', response: decodeRemoteInteractionResponse(value.response), recordedAt: value.recordedAt }
  }
  if (value.type === 'interaction.resolved') {
    return { schemaVersion: 1, minReaderVersion: value.minReaderVersion, type: 'interaction.resolved', response: decodeRemoteInteractionResponse(value.response), recordedAt: value.recordedAt }
  }
  throw new Error('Unknown WAL record type')
}

function validateWalSemantics(sessionId: string, records: SessionWalRecord[]): void {
  const turns = new Map<string, { clientTurnId: string; requestDigest: string; state: RemoteTurnStatus['state'] }>()
  const clientTurnIds = new Set<string>()
  const interactions = new Map<string, 'pending' | 'prepared' | 'resolved'>()
  for (const record of records) {
    if (record.type === 'turn.prepared') {
      if (turns.has(record.turnId) || clientTurnIds.has(record.clientTurnId)) throw new SessionStoreCorruptionError('Duplicate turn identity in WAL')
      turns.set(record.turnId, { clientTurnId: record.clientTurnId, requestDigest: record.requestDigest, state: 'prepared' })
      clientTurnIds.add(record.clientTurnId)
      continue
    }
    if (record.type === 'turn.state') {
      const turn = turns.get(record.turnId)
      if (!turn || turn.clientTurnId !== record.clientTurnId || turn.requestDigest !== record.requestDigest) throw new SessionStoreCorruptionError('Turn state does not match prepared WAL record')
      const allowed: Record<RemoteTurnStatus['state'], RemoteTurnStatus['state'][]> = {
        prepared: ['accepted', 'unknown'], accepted: ['dispatching', 'failed', 'unknown'], dispatching: ['started', 'failed', 'unknown'],
        started: ['completed', 'failed', 'interrupted', 'unknown'], completed: [], failed: [], interrupted: [], unknown: [],
      }
      if (!allowed[turn.state].includes(record.state)) throw new SessionStoreCorruptionError(`Invalid WAL turn transition ${turn.state} -> ${record.state}`)
      turn.state = record.state
      continue
    }
    if (record.type === 'timeline.final') {
      const turn = turns.get(record.turnId)
      if (!turn || (turn.state !== 'dispatching' && turn.state !== 'started')) throw new SessionStoreCorruptionError('Final timeline item is outside an active dispatched turn')
      if (record.item.kind !== 'assistant' && record.item.kind !== 'thinking' && record.item.kind !== 'tool') throw new SessionStoreCorruptionError('Invalid durable timeline item kind')
      if (record.item.turnId !== record.turnId) throw new SessionStoreCorruptionError('Timeline item turn mismatch')
      continue
    }
    if (record.type === 'interaction.requested') {
      const turn = turns.get(record.request.turnId)
      if (!turn || record.request.sessionId !== sessionId || (turn.state !== 'dispatching' && turn.state !== 'started') || interactions.has(record.request.interactionId)) throw new SessionStoreCorruptionError('Invalid interaction request ordering')
      interactions.set(record.request.interactionId, 'pending')
      continue
    }
    if (record.type === 'interaction.response_prepared') {
      if (interactions.get(record.response.interactionId) !== 'pending' || record.response.status === 'stale' || record.response.status === 'timed_out') throw new SessionStoreCorruptionError('Invalid prepared interaction response ordering')
      interactions.set(record.response.interactionId, 'prepared')
      continue
    }
    if (record.type === 'interaction.resolved') {
      const state = interactions.get(record.response.interactionId)
      if (state !== 'pending' && state !== 'prepared') throw new SessionStoreCorruptionError('Invalid interaction resolution ordering')
      interactions.set(record.response.interactionId, 'resolved')
    }
  }
}

function publicRecord(meta: SessionMeta): PublicSessionRecord {
  const { hostSessionId, projectId, runtimeKind, adapterMode, state, createdAt, updatedAt } = meta
  return { hostSessionId, projectId, runtimeKind, adapterMode, state, createdAt, updatedAt }
}

async function assertPrimaryIsNotFuture(path: string): Promise<void> {
  try {
    const bytes = await readFile(path, 'utf8')
    if (bytes.length > MAXIMUM_WAL_RECORD_BYTES) throw new SessionStoreCorruptionError(`Persistent file exceeds limit: ${path}`)
    const value = JSON.parse(bytes) as unknown
    if (isRecord(value) && typeof value.schemaVersion === 'number' && value.schemaVersion > PERSISTENCE_SCHEMA_VERSION) throw new SessionStoreCorruptionError(`Persistent file requires a newer reader: ${path}`)
  } catch (error) {
    if (error instanceof SessionStoreCorruptionError) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
  }
}

async function ensurePrivateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new SessionStoreCorruptionError(`Unsafe session directory: ${path}`)
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new SessionStoreCorruptionError(`Session directory owner mismatch: ${path}`)
  await chmod(path, 0o700)
}

function frame(record: SessionWalRecord): Buffer {
  const payload = Buffer.from(JSON.stringify(record), 'utf8')
  if (payload.length > MAXIMUM_WAL_RECORD_BYTES) throw new Error('WAL record exceeds limit')
  const output = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length)
  FRAME_MAGIC.copy(output, 0)
  output.writeUInt32BE(payload.length, 4)
  output.writeUInt32BE((~payload.length) >>> 0, 8)
  createHash('sha256').update(output.subarray(0, FRAME_PREFIX_BYTES)).digest().copy(output, FRAME_PREFIX_BYTES)
  createHash('sha256').update(payload).digest().copy(output, FRAME_PREFIX_BYTES + 32)
  payload.copy(output, FRAME_HEADER_BYTES)
  return output
}

function validPartialFrameHeader(bytes: Buffer, offset: number): boolean {
  const available = bytes.length - offset
  const magicBytes = Math.min(available, FRAME_MAGIC.length)
  if (!bytes.subarray(offset, offset + magicBytes).equals(FRAME_MAGIC.subarray(0, magicBytes))) return false
  if (available >= 8 && bytes.readUInt32BE(offset + 4) > MAXIMUM_WAL_RECORD_BYTES) return false
  if (available >= FRAME_PREFIX_BYTES) {
    const length = bytes.readUInt32BE(offset + 4)
    if (bytes.readUInt32BE(offset + 8) !== ((~length) >>> 0)) return false
  }
  if (available > FRAME_PREFIX_BYTES) {
    const expected = createHash('sha256').update(bytes.subarray(offset, offset + Math.min(available, FRAME_PREFIX_BYTES))).digest()
    const present = Math.min(available - FRAME_PREFIX_BYTES, 32)
    if (!bytes.subarray(offset + FRAME_PREFIX_BYTES, offset + FRAME_PREFIX_BYTES + present).equals(expected.subarray(0, present))) return false
  }
  return true
}

export class SessionStore {
  private readonly sessionsDirectory: string
  private readonly appendChains = new Map<string, Promise<void>>()
  private createChain = Promise.resolve()

  constructor(private readonly stateDirectory: string, private readonly options: { beforeWalFsync?: (record: SessionWalRecord) => void | Promise<void> } = {}) {
    this.sessionsDirectory = resolve(stateDirectory, 'sessions')
  }

  stateRoot(): string { return this.stateDirectory }

  paths(hostSessionId: string): SessionPaths {
    if (!SESSION_ID_PATTERN.test(hostSessionId)) throw new Error('Invalid hostSessionId')
    const directory = resolve(this.sessionsDirectory, hostSessionId)
    return {
      directory,
      meta: resolve(directory, 'meta.json'), metaBackup: resolve(directory, 'meta.json.bak'),
      runtime: resolve(directory, 'runtime.json'), runtimeBackup: resolve(directory, 'runtime.json.bak'),
      snapshot: resolve(directory, 'snapshot.json'), snapshotBackup: resolve(directory, 'snapshot.json.bak'),
      wal: resolve(directory, 'turns.wal'), attachments: resolve(directory, 'attachments'),
    }
  }

  async create(input: CreateStoredSessionInput): Promise<PublicSessionRecord> {
    const result = this.createChain.then(() => this.createInternal(input))
    this.createChain = result.then(() => undefined, () => undefined)
    return result
  }

  private async createInternal(input: CreateStoredSessionInput): Promise<PublicSessionRecord> {
    assertString(input.ownerPrincipalId, 'ownerPrincipalId', 200); assertString(input.projectId, 'projectId', 200); assertString(input.nativeSessionRef, 'nativeSessionRef')
    await ensurePrivateDirectory(this.sessionsDirectory)
    if ((await readdir(this.sessionsDirectory)).length >= MAXIMUM_SESSIONS) throw new Error('Session capacity exceeded')
    const hostSessionId = input.hostSessionId ?? randomUUID()
    if (!SESSION_ID_PATTERN.test(hostSessionId)) throw new Error('Invalid hostSessionId')
    const paths = this.paths(hostSessionId)
    await mkdir(paths.directory, { mode: 0o700 })
    const now = new Date().toISOString()
    const meta: SessionMeta = {
      schemaVersion: 1, minReaderVersion: MIN_READER_VERSION, hostSessionId, ownerPrincipalId: input.ownerPrincipalId,
      projectId: input.projectId, runtimeKind: input.runtimeKind, adapterMode: input.adapterMode, state: 'idle', createdAt: now, updatedAt: now,
    }
    const runtime: SessionRuntime = { schemaVersion: 1, minReaderVersion: MIN_READER_VERSION, nativeSessionRef: input.nativeSessionRef, workerGeneration: input.workerGeneration ?? 0 }
    try {
      await writeAtomicJson(paths.meta, paths.metaBackup, meta, validateMeta)
      await writeAtomicJson(paths.runtime, paths.runtimeBackup, runtime, validateRuntime)
      await ensurePrivateDirectory(paths.attachments)
      const wal = await open(paths.wal, 'wx', 0o600); await wal.sync(); await wal.close()
    } catch (error) { await rm(paths.directory, { recursive: true, force: true }); throw error }
    return publicRecord(meta)
  }

  private async readInternalUnchecked(hostSessionId: string): Promise<InternalSessionRecord> {
    const paths = this.paths(hostSessionId)
    try {
      await assertPrimaryIsNotFuture(paths.meta)
      await assertPrimaryIsNotFuture(paths.runtime)
      const meta = await readAtomicJson(paths.meta, paths.metaBackup, validateMeta)
      const runtime = await readAtomicJson(paths.runtime, paths.runtimeBackup, validateRuntime)
      if (!meta || !runtime) throw new Error('Missing session metadata')
      if (meta.value.hostSessionId !== hostSessionId) throw new Error('Session identity mismatch')
      return { meta: meta.value, runtime: runtime.value }
    } catch (error) { throw new SessionStoreCorruptionError(`Cannot read session ${hostSessionId}`, error) }
  }

  async getInternal(hostSessionId: string, principalId?: string): Promise<InternalSessionRecord> {
    const record = await this.readInternalUnchecked(hostSessionId)
    if (principalId !== undefined && record.meta.ownerPrincipalId !== principalId) throw new Error('Session not found')
    return record
  }

  async getPublic(hostSessionId: string, principalId: string): Promise<PublicSessionRecord> {
    return publicRecord((await this.getInternal(hostSessionId, principalId)).meta)
  }

  async list(principalId: string, filter: { projectId?: string; runtimeKind?: RemoteRuntimeKind } = {}): Promise<PublicSessionRecord[]> {
    await ensurePrivateDirectory(this.sessionsDirectory)
    const entries = await readdir(this.sessionsDirectory, { withFileTypes: true })
    if (entries.length > MAXIMUM_SESSIONS) throw new SessionStoreCorruptionError('Session capacity exceeded')
    const records: PublicSessionRecord[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) throw new SessionStoreCorruptionError(`Unexpected session ledger entry: ${entry.name}`)
      const record = await this.readInternalUnchecked(entry.name)
      if (record.meta.ownerPrincipalId !== principalId) continue
      if (filter.projectId && record.meta.projectId !== filter.projectId) continue
      if (filter.runtimeKind && record.meta.runtimeKind !== filter.runtimeKind) continue
      records.push(publicRecord(record.meta))
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async listAllInternal(): Promise<InternalSessionRecord[]> {
    await ensurePrivateDirectory(this.sessionsDirectory)
    const entries = await readdir(this.sessionsDirectory, { withFileTypes: true })
    if (entries.length > MAXIMUM_SESSIONS) throw new SessionStoreCorruptionError('Session capacity exceeded')
    const records: InternalSessionRecord[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !SESSION_ID_PATTERN.test(entry.name)) throw new SessionStoreCorruptionError(`Unexpected session ledger entry: ${entry.name}`)
      records.push(await this.readInternalUnchecked(entry.name))
    }
    return records
  }

  async updateState(hostSessionId: string, state: PublicSessionState): Promise<void> {
    const paths = this.paths(hostSessionId)
    const current = (await this.readInternalUnchecked(hostSessionId)).meta
    await writeAtomicJson(paths.meta, paths.metaBackup, { ...current, state, updatedAt: new Date().toISOString() }, validateMeta)
  }

  async updateWorkerGeneration(hostSessionId: string, workerGeneration: number): Promise<void> {
    if (!Number.isSafeInteger(workerGeneration) || workerGeneration < 0) throw new Error('Invalid workerGeneration')
    const paths = this.paths(hostSessionId)
    const current = (await this.readInternalUnchecked(hostSessionId)).runtime
    await assertPrimaryIsNotFuture(paths.runtime)
    await writeAtomicJson(paths.runtime, paths.runtimeBackup, { ...current, workerGeneration }, validateRuntime)
  }

  async append(hostSessionId: string, record: SessionWalRecord): Promise<void> {
    validateWalRecord(record)
    const previous = this.appendChains.get(hostSessionId) ?? Promise.resolve()
    const next = previous.then(async () => {
      const paths = this.paths(hostSessionId)
      await this.readInternalUnchecked(hostSessionId)
      const bytes = frame(record)
      const handle = await open(paths.wal, 'r+', 0o600)
      const originalSize = (await handle.stat()).size
      if (originalSize + bytes.length > MAXIMUM_WAL_BYTES) { await handle.close(); throw new Error('Session WAL exceeds limit') }
      try {
        let written = 0
        while (written < bytes.length) {
          const result = await handle.write(bytes, written, bytes.length - written, originalSize + written)
          if (result.bytesWritten < 1) throw new Error('WAL write made no progress')
          written += result.bytesWritten
        }
        await this.options.beforeWalFsync?.(record)
        await handle.sync()
      } catch (error) {
        await handle.truncate(originalSize).catch(() => undefined)
        await handle.sync().catch(() => undefined)
        await handle.close().catch(() => undefined)
        throw error
      }
      await handle.close()
    })
    this.appendChains.set(hostSessionId, next.catch(() => undefined))
    return next
  }

  async readWal(hostSessionId: string): Promise<SessionWalRecord[]> {
    const paths = this.paths(hostSessionId)
    await this.readInternalUnchecked(hostSessionId)
    const handle = await open(paths.wal, 'r+')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > MAXIMUM_WAL_BYTES) throw new SessionStoreCorruptionError('Unsafe or oversized session WAL')
      const bytes = await handle.readFile()
      if (bytes.length !== info.size) throw new SessionStoreCorruptionError('Session WAL changed during read')
      const records: SessionWalRecord[] = []
      let offset = 0
      while (offset < bytes.length) {
        const remaining = bytes.length - offset
        if (remaining < FRAME_HEADER_BYTES) {
          if (!validPartialFrameHeader(bytes, offset)) throw new SessionStoreCorruptionError('Invalid torn WAL frame header')
          await handle.truncate(offset); await handle.sync(); break
        }
        if (!bytes.subarray(offset, offset + 4).equals(FRAME_MAGIC)) throw new SessionStoreCorruptionError('Invalid WAL frame magic')
        const length = bytes.readUInt32BE(offset + 4)
        if (length > MAXIMUM_WAL_RECORD_BYTES || bytes.readUInt32BE(offset + 8) !== ((~length) >>> 0)) throw new SessionStoreCorruptionError('Invalid WAL frame length')
        const expectedHeader = createHash('sha256').update(bytes.subarray(offset, offset + FRAME_PREFIX_BYTES)).digest()
        if (!bytes.subarray(offset + FRAME_PREFIX_BYTES, offset + FRAME_PREFIX_BYTES + 32).equals(expectedHeader)) throw new SessionStoreCorruptionError('WAL frame header checksum mismatch')
        const end = offset + FRAME_HEADER_BYTES + length
        if (end > bytes.length) { await handle.truncate(offset); await handle.sync(); break }
        const expected = bytes.subarray(offset + FRAME_PREFIX_BYTES + 32, offset + FRAME_HEADER_BYTES)
        const payload = bytes.subarray(offset + FRAME_HEADER_BYTES, end)
        const actual = createHash('sha256').update(payload).digest()
        if (!actual.equals(expected)) throw new SessionStoreCorruptionError('WAL payload checksum mismatch')
        try { records.push(validateWalRecord(JSON.parse(payload.toString('utf8')))) }
        catch (error) { throw new SessionStoreCorruptionError('Invalid WAL record', error) }
        offset = end
      }
      validateWalSemantics(hostSessionId, records)
      return records
    } finally { await handle.close() }
  }

  async writeSnapshot(hostSessionId: string, response: RemoteSnapshotResponse): Promise<void> {
    const paths = this.paths(hostSessionId)
    await assertPrimaryIsNotFuture(paths.snapshot)
    const canonical = decodeRemoteSnapshotResponse(response)
    const stored: StoredSnapshot = { schemaVersion: 1, minReaderVersion: MIN_READER_VERSION, response: canonical }
    await writeAtomicJson(paths.snapshot, paths.snapshotBackup, stored, validateSnapshot)
  }

  async readSnapshot(hostSessionId: string): Promise<RemoteSnapshotResponse | null> {
    const paths = this.paths(hostSessionId)
    try { await assertPrimaryIsNotFuture(paths.snapshot); return (await readAtomicJson(paths.snapshot, paths.snapshotBackup, validateSnapshot))?.value.response ?? null }
    catch (error) { throw new SessionStoreCorruptionError(`Cannot read session snapshot ${hostSessionId}`, error) }
  }

  static emptySnapshot(record: PublicSessionRecord): RemoteSessionSnapshot {
    return {
      schemaVersion: 1, minReaderVersion: MIN_READER_VERSION, sessionId: record.hostSessionId,
      runtimeKind: record.runtimeKind, projectId: record.projectId, items: [], pendingInteractions: [], turns: [], updatedAt: record.updatedAt,
    }
  }
}
