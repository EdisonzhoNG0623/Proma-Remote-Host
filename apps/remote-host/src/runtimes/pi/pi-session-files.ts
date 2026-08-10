import { chmod, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { RemoteSnapshotItem } from '@proma/remote-host-protocol'
import { readAtomicJson, writeAtomicJson } from '../../config/atomic-json-store.js'

export interface PiSessionManagerLike {
  getSessionFile(): string
  getSessionId(): string
  getCwd(): string
  setSessionFile(path: string): void
  getEntries(): unknown[]
}

export interface PiSessionManagerApi {
  create(cwd: string, sessionDir?: string): PiSessionManagerLike
  open(path: string, sessionDir?: string, cwdOverride?: string): PiSessionManagerLike
}

interface BindingFile {
  schemaVersion: 1
  entries: Record<string, RemoteSnapshotItem[]>
}

const HOST_SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/
const NATIVE_ENTRY_ID = /^[A-Za-z0-9_-]{1,200}$/

function validateBindingFile(value: unknown): BindingFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Pi binding sidecar')
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1 || typeof record.entries !== 'object' || record.entries === null || Array.isArray(record.entries)) throw new Error('Invalid Pi binding sidecar')
  const entries = record.entries as Record<string, unknown>
  if (Object.keys(entries).length > 100_000) throw new Error('Pi binding sidecar exceeds entry limit')
  for (const [key, items] of Object.entries(entries)) {
    if (!NATIVE_ENTRY_ID.test(key) || !Array.isArray(items) || items.length > 100) throw new Error('Invalid Pi binding entry')
    for (const item of items) {
      if (typeof item !== 'object' || item === null || typeof (item as { id?: unknown }).id !== 'string' || typeof (item as { turnId?: unknown }).turnId !== 'string') throw new Error('Invalid Pi binding item')
    }
  }
  return value as BindingFile
}

async function ensurePrivateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Pi session directory is unsafe')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('Pi session directory owner mismatch')
  await chmod(path, 0o700)
  return realpath(path)
}

export class PiSessionFiles {
  private readonly root: string

  constructor(runtimeStateRoot: string, private readonly managers: PiSessionManagerApi) {
    this.root = resolve(runtimeStateRoot, 'sessions')
  }

  private sessionDirectory(hostSessionId: string): string {
    if (!HOST_SESSION_ID.test(hostSessionId)) throw new Error('Invalid Host session identifier')
    return resolve(this.root, hostSessionId)
  }

  private sidecarPaths(hostSessionId: string): { primary: string; backup: string } {
    const directory = this.sessionDirectory(hostSessionId)
    return { primary: resolve(directory, 'proma-bindings.json'), backup: resolve(directory, 'proma-bindings.json.bak') }
  }

  async create(hostSessionId: string, projectCwd: string): Promise<PiSessionManagerLike> {
    const sessionDirectory = await ensurePrivateDirectory(this.sessionDirectory(hostSessionId))
    const manager = this.managers.create(projectCwd, sessionDirectory)
    const nativeSessionRef = resolve(manager.getSessionFile())
    if (dirname(nativeSessionRef) !== sessionDirectory) throw new Error('Pi native session path escaped its private directory')
    const handle = await open(nativeSessionRef, 'wx', 0o600)
    await handle.close()
    try {
      // Pi 0.82.1 materializes a valid header when an existing empty explicit file is selected.
      manager.setSessionFile(nativeSessionRef)
      await this.validateNativeFile(hostSessionId, nativeSessionRef)
      return manager
    } catch (error) {
      await unlink(nativeSessionRef).catch(() => undefined)
      throw error
    }
  }

  async resume(hostSessionId: string, projectCwd: string, nativeSessionRef: string): Promise<PiSessionManagerLike> {
    if (!isAbsolute(nativeSessionRef)) throw new Error('Pi native session reference must be absolute')
    const expected = await this.validateNativeFile(hostSessionId, nativeSessionRef)
    const manager = this.managers.open(expected, dirname(expected), projectCwd)
    if (resolve(manager.getSessionFile()) !== expected) throw new Error('Pi resumed a different native session file')
    if (resolve(manager.getCwd()) !== resolve(projectCwd)) throw new Error('Pi resumed with a different project cwd')
    if (!manager.getSessionId()) throw new Error('Pi native session identity is missing')
    return manager
  }

  async validateNativeFile(hostSessionId: string, nativeSessionRef: string): Promise<string> {
    const sessionDirectory = await ensurePrivateDirectory(this.sessionDirectory(hostSessionId))
    const expected = resolve(nativeSessionRef)
    if (dirname(expected) !== sessionDirectory) throw new Error('Pi native session path escaped its private directory')
    const info = await lstat(expected)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Pi native session must be a regular non-symlink file')
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('Pi native session owner mismatch')
    await chmod(expected, 0o600)
    if (await realpath(expected) !== expected) throw new Error('Pi native session realpath mismatch')
    return expected
  }

  async loadBindings(hostSessionId: string): Promise<Record<string, RemoteSnapshotItem[]>> {
    const paths = this.sidecarPaths(hostSessionId)
    for (const path of [paths.primary, paths.backup]) {
      try { if ((await lstat(path)).size > 64 * 1024 * 1024) throw new Error('Pi binding sidecar exceeds byte limit') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    const loaded = await readAtomicJson(paths.primary, paths.backup, validateBindingFile)
    return loaded?.value.entries ?? {}
  }

  async bind(hostSessionId: string, nativeEntryId: string, items: RemoteSnapshotItem[]): Promise<void> {
    if (!NATIVE_ENTRY_ID.test(nativeEntryId) || items.length === 0 || items.length > 100) throw new Error('Invalid Pi native entry binding')
    const entries = await this.loadBindings(hostSessionId)
    const existing = entries[nativeEntryId]
    if (existing && JSON.stringify(existing) !== JSON.stringify(items)) throw new Error('Pi native entry binding changed')
    entries[nativeEntryId] = items.map((item) => ({ ...item }))
    const next = { schemaVersion: 1 as const, entries }
    if (Buffer.byteLength(JSON.stringify(next), 'utf8') > 64 * 1024 * 1024) throw new Error('Pi binding sidecar exceeds byte limit')
    const paths = this.sidecarPaths(hostSessionId)
    await writeAtomicJson(paths.primary, paths.backup, next, validateBindingFile)
  }
}
