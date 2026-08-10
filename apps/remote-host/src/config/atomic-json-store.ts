import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'

export class AtomicStoreCorruptionError extends Error {
  constructor(readonly primaryPath: string, readonly backupPath: string, cause?: unknown) {
    super(`Atomic JSON store is corrupt: ${primaryPath} and ${backupPath}`, { cause })
    this.name = 'AtomicStoreCorruptionError'
  }
}

function assertCurrentUserOwns(path: string, uid: number): void {
  if (typeof process.getuid === 'function' && uid !== process.getuid()) throw new Error(`Atomic store owner mismatch: ${path}`)
}

async function safeRegularFileExists(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Atomic store path must be a regular file: ${path}`)
    assertCurrentUserOwns(path, info.uid)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Atomic store directory is unsafe: ${directory}`)
  assertCurrentUserOwns(directory, info.uid)
  await chmod(directory, 0o700)
}

async function syncDirectory(directory: string): Promise<void> {
  let handle
  try {
    handle = await open(directory, 'r')
    await handle.sync()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  } finally {
    await handle?.close()
  }
}

async function writeTemporary(path: string, bytes: Uint8Array): Promise<string> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temporary, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => undefined)
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  await handle.close()
  return temporary
}

async function replaceWithBytes(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = await writeTemporary(path, bytes)
  try {
    await rename(temporary, path)
    await chmod(path, 0o600)
    await syncDirectory(dirname(path))
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function writeAtomicJson(
  path: string,
  backupPath: string,
  value: unknown,
  validateExisting?: (value: unknown) => unknown,
): Promise<void> {
  const directory = dirname(path)
  await ensurePrivateDirectory(directory)
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
  const temporary = await writeTemporary(path, bytes)
  try {
    if (await safeRegularFileExists(path)) {
      const previous = await readFile(path)
      let safeToBackup = true
      if (validateExisting) {
        try { validateExisting(JSON.parse(previous.toString('utf8'))) } catch { safeToBackup = false }
      }
      if (safeToBackup) await replaceWithBytes(backupPath, previous)
    }
    await rename(temporary, path)
    await chmod(path, 0o600)
    await syncDirectory(directory)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function readAtomicJson<T>(
  path: string,
  backupPath: string,
  validate: (value: unknown) => T,
): Promise<{ value: T; source: 'primary' | 'backup' } | null> {
  const primaryExists = await safeRegularFileExists(path)
  const backupExists = await safeRegularFileExists(backupPath)
  if (!primaryExists && !backupExists) return null

  let primaryError: unknown
  if (primaryExists) {
    try {
      return { value: validate(JSON.parse(await readFile(path, 'utf8'))), source: 'primary' }
    } catch (error) {
      primaryError = error
    }
  }

  if (backupExists) {
    try {
      return { value: validate(JSON.parse(await readFile(backupPath, 'utf8'))), source: 'backup' }
    } catch (error) {
      throw new AtomicStoreCorruptionError(path, backupPath, new AggregateError([primaryError, error].filter(Boolean)))
    }
  }
  throw new AtomicStoreCorruptionError(path, backupPath, primaryError)
}
