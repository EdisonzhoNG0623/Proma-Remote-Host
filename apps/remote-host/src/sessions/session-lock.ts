import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'

interface LockOwner {
  version: 1
  pid: number
  processStart: string
  nonce: string
}

export interface NativeSessionIdentity {
  runtimeKind: RemoteRuntimeKind
  nativeSessionRef: string
}

export interface HeldSessionLock {
  path: string
  release(): Promise<void>
}

export class SessionLockConflictError extends Error {
  readonly code = 'native_session_locked'
  constructor() {
    super('Native runtime session already has an active writer')
    this.name = 'SessionLockConflictError'
  }
}

function parseOwner(value: unknown): LockOwner {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid session lock owner')
  const owner = value as Record<string, unknown>
  if (owner.version !== 1 || !Number.isInteger(owner.pid) || Number(owner.pid) < 1 || typeof owner.processStart !== 'string' || typeof owner.nonce !== 'string' || owner.nonce.length < 8) throw new Error('Invalid session lock owner')
  return { version: 1, pid: Number(owner.pid), processStart: owner.processStart, nonce: owner.nonce }
}

async function linuxProcessStart(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const closing = stat.lastIndexOf(')')
    if (closing < 0) return null
    return stat.slice(closing + 2).trim().split(/\s+/)[19] ?? null
  } catch { return null }
}

async function syncHandle(handle: Awaited<ReturnType<typeof open>>): Promise<void> {
  try { await handle.sync() } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try { await syncHandle(handle) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  } finally { await handle.close() }
}

async function ensureLockRoot(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe session lock root')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('Session lock root owner mismatch')
  await chmod(path, 0o700)
}

async function currentProcessStart(): Promise<string> {
  return process.platform === 'linux' ? (await linuxProcessStart(process.pid) ?? `pid-${process.pid}`) : `pid-${process.pid}`
}

async function defaultProcessAlive(owner: LockOwner): Promise<boolean> {
  try { process.kill(owner.pid, 0) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
  }
  if (process.platform !== 'linux') return true
  const start = await linuxProcessStart(owner.pid)
  return start !== null && start === owner.processStart
}

export class SessionLockManager {
  constructor(
    private readonly root: string,
    private readonly options: { processAlive?: (owner: LockOwner) => Promise<boolean>; incompleteGraceMs?: number; beforeReleaseRename?: () => void | Promise<void>; beforeReleaseRemove?: () => void | Promise<void> } = {},
  ) {}

  lockPath(identity: NativeSessionIdentity): string {
    if (identity.nativeSessionRef.length === 0 || identity.nativeSessionRef.length > 16_384) throw new Error('Invalid native session identity')
    const digest = createHash('sha256').update(identity.runtimeKind).update('\0').update(identity.nativeSessionRef, 'utf8').digest('hex')
    return resolve(this.root, `${digest}.lock`)
  }

  async acquire(identity: NativeSessionIdentity): Promise<HeldSessionLock> {
    await ensureLockRoot(this.root)
    const path = this.lockPath(identity)
    const owner: LockOwner = { version: 1, pid: process.pid, processStart: await currentProcessStart(), nonce: randomUUID() }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await mkdir(path, { mode: 0o700 })
        try {
          const ownerPath = resolve(path, 'owner.json')
          await writeFile(ownerPath, `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 })
          const ownerHandle = await open(ownerPath, 'r+')
          try { await syncHandle(ownerHandle) } finally { await ownerHandle.close() }
          await syncDirectory(path); await syncDirectory(this.root)
        } catch (error) { await rm(path, { recursive: true, force: true }); throw error }
        let released = false
        let releaseQuarantine: string | undefined
        return {
          path,
          release: async () => {
            if (released) return
            if (!releaseQuarantine) {
              let current: LockOwner
              try { current = parseOwner(JSON.parse(await readFile(resolve(path, 'owner.json'), 'utf8'))) }
              catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
                const lockStillExists = await lstat(path).then(() => true, (statError) => {
                  if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return false
                  throw statError
                })
                if (lockStillExists) throw new Error('Session lock owner disappeared before release')
                released = true
                return
              }
              if (current.nonce !== owner.nonce) throw new Error('Session lock ownership changed')
              const quarantine = `${path}.release-${randomUUID()}`
              await this.options.beforeReleaseRename?.()
              await rename(path, quarantine)
              releaseQuarantine = quarantine
              await syncDirectory(this.root)
            }
            await this.options.beforeReleaseRemove?.()
            await rm(releaseQuarantine, { recursive: true, force: true })
            await syncDirectory(this.root)
            releaseQuarantine = undefined
            released = true
          },
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }

      let info
      try { info = await lstat(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe session lock path')
      let existing: LockOwner | null
      let ownerText: string | null = null
      try { ownerText = await readFile(resolve(path, 'owner.json'), 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (ownerText !== null) {
        try { existing = parseOwner(JSON.parse(ownerText)) }
        catch { existing = null }
      } else existing = null
      if (existing === null) {
        const refreshed = await lstat(path).catch((error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        })
        if (!refreshed) continue
        if (Date.now() - refreshed.mtimeMs < (this.options.incompleteGraceMs ?? 30_000)) throw new SessionLockConflictError()
      }
      if (existing && await (this.options.processAlive ?? defaultProcessAlive)(existing)) throw new SessionLockConflictError()
      const quarantine = `${path}.stale-${randomUUID()}`
      try { await rename(path, quarantine); await syncDirectory(this.root) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      await rm(quarantine, { recursive: true, force: true })
    }
    throw new SessionLockConflictError()
  }
}
