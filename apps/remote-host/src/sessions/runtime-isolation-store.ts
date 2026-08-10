import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { RemoteAdapterMode, RemoteRuntimeKind } from '@proma/remote-host-protocol'

export interface RuntimeIsolationFailure {
  schemaVersion: 1
  minReaderVersion: '0.1.0'
  failureId: string
  hostSessionId: string
  runtimeKind: RemoteRuntimeKind
  adapterMode: RemoteAdapterMode
  createdAt: string
}

function parse(value: unknown): RuntimeIsolationFailure {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid runtime isolation failure')
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1 || record.minReaderVersion !== '0.1.0' || typeof record.failureId !== 'string' || !/^[0-9a-f-]{36}$/.test(record.failureId) || typeof record.hostSessionId !== 'string' || !/^[0-9a-f-]{36}$/.test(record.hostSessionId) || (record.runtimeKind !== 'pi' && record.runtimeKind !== 'claude-code' && record.runtimeKind !== 'codex') || (record.adapterMode !== 'pi-sdk' && record.adapterMode !== 'claude-agent-sdk' && record.adapterMode !== 'codex-app-server') || typeof record.createdAt !== 'string') throw new Error('Invalid runtime isolation failure')
  return record as unknown as RuntimeIsolationFailure
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try { await handle.sync() } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM' && code !== 'EACCES')) throw error
  } finally { await handle.close() }
}

export class RuntimeIsolationStore {
  private readonly directory: string
  constructor(stateDirectory: string) { this.directory = resolve(stateDirectory, 'runtime-isolation-failures') }

  private async ensure(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const info = await lstat(this.directory)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Unsafe runtime isolation store')
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('Runtime isolation store owner mismatch')
    await chmod(this.directory, 0o700)
  }

  async record(input: { hostSessionId: string; runtimeKind: RemoteRuntimeKind; adapterMode: RemoteAdapterMode }): Promise<RuntimeIsolationFailure> {
    await this.ensure()
    const failure: RuntimeIsolationFailure = { schemaVersion: 1, minReaderVersion: '0.1.0', failureId: randomUUID(), ...input, createdAt: new Date().toISOString() }
    const temporary = resolve(this.directory, `.tmp-${randomUUID()}`)
    const finalPath = resolve(this.directory, `${failure.failureId}.json`)
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(`${JSON.stringify(failure)}\n`); await handle.sync() } catch (error) { await handle.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); throw error }
    await handle.close()
    try { await rename(temporary, finalPath); await syncDirectory(this.directory) } catch (error) { await unlink(temporary).catch(() => undefined); throw error }
    return failure
  }

  async list(): Promise<RuntimeIsolationFailure[]> {
    await this.ensure()
    const entries = await readdir(this.directory, { withFileTypes: true })
    const visible = entries.filter((entry) => !entry.name.startsWith('.tmp-'))
    if (visible.length > 100) throw new Error('Runtime isolation failure capacity exceeded')
    const failures: RuntimeIsolationFailure[] = []
    for (const entry of visible) {
      if (!entry.isFile() || !/^[0-9a-f-]{36}\.json$/.test(entry.name)) throw new Error('Unexpected runtime isolation store entry')
      const path = resolve(this.directory, entry.name)
      const info = await lstat(path)
      if (info.isSymbolicLink() || !info.isFile() || info.size > 16_384) throw new Error('Unsafe runtime isolation failure record')
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('Runtime isolation failure owner mismatch')
      const failure = parse(JSON.parse(await readFile(path, 'utf8')))
      if (`${failure.failureId}.json` !== entry.name) throw new Error('Runtime isolation failure identity mismatch')
      failures.push(failure)
    }
    return failures
  }

  async resolve(failureId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(failureId)) throw new Error('Invalid runtime isolation failure identity')
    await this.ensure()
    await unlink(resolve(this.directory, `${failureId}.json`))
    await syncDirectory(this.directory)
  }
}
