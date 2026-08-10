import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { RemoteHostPaths } from '../config/paths.js'

interface PairOperation {
  version: 1
  type: 'pair'
  tokenId: string
  sha256: string
  createdAt: string
}

interface RevokeOperation {
  version: 1
  type: 'revoke'
  eventId: string
  tokenId: string
  createdAt: string
}

interface CheckpointOperation {
  version: 1
  type: 'checkpoint'
  eventId: string
  createdAt: string
  pairs: Array<{ tokenId: string; sha256: string; createdAt: string }>
  revoked: string[]
  covers: string[]
}

type TokenOperation = PairOperation | RevokeOperation | CheckpointOperation

interface TokenLedgerState {
  pairs: Map<string, PairOperation>
  revoked: Set<string>
}

interface LedgerScan {
  state: TokenLedgerState
  operationFiles: string[]
}

export interface PairingToken {
  tokenId: string
  token: string
  createdAt: string
}

export interface TokenStoreOptions {
  compactionThreshold?: number
  onLedgerScan?: () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertOwned(path: string, uid: number): void {
  if (typeof process.getuid === 'function' && uid !== process.getuid()) throw new Error(`Token ledger owner mismatch: ${path}`)
}

function pairSnapshot(value: unknown): { tokenId: string; sha256: string; createdAt: string } {
  if (!isRecord(value) || typeof value.tokenId !== 'string' || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) || typeof value.createdAt !== 'string') {
    throw new Error('Invalid token checkpoint pair')
  }
  return { tokenId: value.tokenId, sha256: value.sha256, createdAt: value.createdAt }
}

function validateOperation(value: unknown): TokenOperation {
  if (!isRecord(value) || value.version !== 1 || typeof value.createdAt !== 'string') throw new Error('Invalid token ledger operation')
  if (value.type === 'pair' && typeof value.tokenId === 'string' && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)) {
    return { version: 1, type: 'pair', tokenId: value.tokenId, sha256: value.sha256, createdAt: value.createdAt }
  }
  if (value.type === 'revoke' && typeof value.eventId === 'string' && typeof value.tokenId === 'string') {
    return { version: 1, type: 'revoke', eventId: value.eventId, tokenId: value.tokenId, createdAt: value.createdAt }
  }
  if (value.type === 'checkpoint' && typeof value.eventId === 'string' && Array.isArray(value.pairs) && Array.isArray(value.revoked) && value.revoked.every((item) => typeof item === 'string') && Array.isArray(value.covers) && value.covers.every((item) => typeof item === 'string')) {
    return { version: 1, type: 'checkpoint', eventId: value.eventId, createdAt: value.createdAt, pairs: value.pairs.map(pairSnapshot), revoked: value.revoked, covers: value.covers }
  }
  throw new Error('Invalid token ledger operation type')
}

async function syncDirectory(directory: string): Promise<void> {
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  } finally { await handle?.close() }
}

async function ensureLedgerDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Token ledger directory is unsafe: ${directory}`)
  assertOwned(directory, info.uid)
  await chmod(directory, 0o700)
}

async function appendOperation(directory: string, fileName: string, operation: TokenOperation): Promise<void> {
  await ensureLedgerDirectory(directory)
  const finalPath = resolve(directory, fileName)
  const temporaryPath = resolve(directory, `.tmp-${randomUUID()}`)
  const handle = await open(temporaryPath, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(operation)}\n`, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(temporaryPath).catch(() => undefined)
    throw error
  }
  await handle.close()
  try {
    await rename(temporaryPath, finalPath)
    await chmod(finalPath, 0o600)
    await syncDirectory(directory)
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined)
    throw error
  }
}

function mergePair(pairs: Map<string, PairOperation>, pair: PairOperation): void {
  const previous = pairs.get(pair.tokenId)
  if (previous && previous.sha256 !== pair.sha256) throw new Error('Conflicting token pair operations')
  pairs.set(pair.tokenId, pair)
}

async function scanLedger(directory: string, onScan?: () => void): Promise<LedgerScan> {
  onScan?.()
  try {
    const info = await lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Token ledger directory is unsafe: ${directory}`)
    assertOwned(directory, info.uid)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: { pairs: new Map(), revoked: new Set() }, operationFiles: [] }
    throw error
  }
  const entries = await readdir(directory, { withFileTypes: true })
  const operationEntries = entries.filter((entry) => !entry.name.startsWith('.tmp-'))
  if (operationEntries.length > 50_000) throw new Error('Token ledger exceeds operation limit')
  const operations: TokenOperation[] = []
  const operationFiles: string[] = []
  for (const entry of operationEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) throw new Error(`Unexpected token ledger entry: ${entry.name}`)
    const path = resolve(directory, entry.name)
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Token ledger entry is unsafe: ${entry.name}`)
    assertOwned(path, info.uid)
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error(`Token ledger entry permissions are unsafe: ${entry.name}`)
    operations.push(validateOperation(JSON.parse(await readFile(path, 'utf8'))))
    operationFiles.push(entry.name)
  }
  const pairs = new Map<string, PairOperation>()
  const revoked = new Set<string>()
  for (const operation of operations) {
    if (operation.type === 'pair') mergePair(pairs, operation)
    else if (operation.type === 'revoke') revoked.add(operation.tokenId)
    else {
      for (const pair of operation.pairs) mergePair(pairs, { version: 1, type: 'pair', ...pair })
      for (const tokenId of operation.revoked) revoked.add(tokenId)
    }
  }
  return { state: { pairs, revoked }, operationFiles }
}

async function ledgerGeneration(directory: string): Promise<string> {
  try {
    const info = await stat(directory, { bigint: true })
    return `${info.dev}:${info.ino}:${info.mtimeNs}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'
    throw error
  }
}

export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

export function constantTimeTokenHashEquals(expectedHex: string, token: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(hashBearerToken(token), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function readBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  if (typeof authorizationHeader !== 'string') return null
  const match = /^Bearer ([A-Za-z0-9_-]{40,256})$/.exec(authorizationHeader)
  return match?.[1] ?? null
}

export class TokenStore {
  private cached: { generation: string; scan: LedgerScan } | null = null
  private refreshing: Promise<LedgerScan> | null = null
  private readonly compactionThreshold: number

  constructor(private readonly paths: RemoteHostPaths, private readonly options: TokenStoreOptions = {}) {
    this.compactionThreshold = options.compactionThreshold ?? 256
  }

  private async refreshConsistentSnapshot(): Promise<LedgerScan> {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const before = await ledgerGeneration(this.paths.tokenLedgerDirectory)
      const scan = await scanLedger(this.paths.tokenLedgerDirectory, this.options.onLedgerScan)
      const after = await ledgerGeneration(this.paths.tokenLedgerDirectory)
      if (before === after) {
        this.cached = { generation: after, scan }
        return scan
      }
    }
    throw new Error('Token ledger changed too frequently to read a consistent snapshot')
  }

  private async load(): Promise<LedgerScan> {
    const generation = await ledgerGeneration(this.paths.tokenLedgerDirectory)
    if (this.cached?.generation === generation) return this.cached.scan
    if (this.refreshing) return this.refreshing
    this.refreshing = this.refreshConsistentSnapshot()
    try { return await this.refreshing } finally { this.refreshing = null }
  }

  private invalidate(): void {
    this.cached = null
  }

  private async compactIfNeeded(scan: LedgerScan): Promise<void> {
    if (scan.operationFiles.length <= this.compactionThreshold) return
    const eventId = randomUUID()
    const activePairs = [...scan.state.pairs.values()]
      .filter((pair) => !scan.state.revoked.has(pair.tokenId))
      .map(({ tokenId, sha256, createdAt }) => ({ tokenId, sha256, createdAt }))
    const checkpointName = `checkpoint-${eventId}.json`
    await appendOperation(this.paths.tokenLedgerDirectory, checkpointName, {
      version: 1, type: 'checkpoint', eventId, createdAt: new Date().toISOString(), pairs: activePairs, revoked: [...scan.state.revoked], covers: scan.operationFiles,
    })
    for (const fileName of scan.operationFiles) await unlink(resolve(this.paths.tokenLedgerDirectory, fileName)).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    })
    await syncDirectory(this.paths.tokenLedgerDirectory)
    this.invalidate()
  }

  async pair(): Promise<PairingToken> {
    const before = await this.load()
    if (activeCount(before.state) >= 100) throw new Error('Token limit reached')
    const tokenId = randomUUID()
    const token = `prh_${randomBytes(32).toString('base64url')}`
    const createdAt = new Date().toISOString()
    await appendOperation(this.paths.tokenLedgerDirectory, `pair-${tokenId}.json`, {
      version: 1, type: 'pair', tokenId, sha256: hashBearerToken(token), createdAt,
    })
    this.invalidate()
    const after = await this.load()
    if (activeCount(after.state) > 100) {
      const eventId = randomUUID()
      await appendOperation(this.paths.tokenLedgerDirectory, `revoke-${tokenId}-${eventId}.json`, {
        version: 1, type: 'revoke', eventId, tokenId, createdAt: new Date().toISOString(),
      })
      this.invalidate()
      throw new Error('Token limit reached concurrently')
    }
    await this.compactIfNeeded(after)
    return { tokenId, token, createdAt }
  }

  async identify(token: string): Promise<string | null> {
    const state = (await this.load()).state
    const matches: string[] = []
    for (const record of state.pairs.values()) {
      if (constantTimeTokenHashEquals(record.sha256, token) && !state.revoked.has(record.tokenId)) matches.push(record.tokenId)
    }
    return matches.length === 1 ? matches[0]! : null
  }

  async verify(token: string): Promise<boolean> {
    return await this.identify(token) !== null
  }

  async revoke(tokenId: string): Promise<boolean> {
    const before = await this.load()
    if (!before.state.pairs.has(tokenId) || before.state.revoked.has(tokenId)) return false
    const eventId = randomUUID()
    await appendOperation(this.paths.tokenLedgerDirectory, `revoke-${tokenId}-${eventId}.json`, {
      version: 1, type: 'revoke', eventId, tokenId, createdAt: new Date().toISOString(),
    })
    this.invalidate()
    await this.compactIfNeeded(await this.load())
    return true
  }

  async count(): Promise<number> {
    return activeCount((await this.load()).state)
  }
}

function activeCount(state: TokenLedgerState): number {
  let count = 0
  for (const tokenId of state.pairs.keys()) if (!state.revoked.has(tokenId)) count += 1
  return count
}
