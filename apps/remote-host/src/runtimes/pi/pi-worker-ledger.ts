import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readAtomicJson, writeAtomicJson } from '../../config/atomic-json-store.js'

interface WorkerRecord { pid: number; generation: number; startTimeTicks: string }
interface WorkerLedgerFile { schemaVersion: 1; workers: Record<string, WorkerRecord> }

const ID = /^[A-Za-z0-9_-]{1,200}$/

function validate(value: unknown): WorkerLedgerFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Pi worker ledger')
  const source = value as Record<string, unknown>
  if (source.schemaVersion !== 1 || typeof source.workers !== 'object' || source.workers === null || Array.isArray(source.workers)) throw new Error('Invalid Pi worker ledger')
  const workers: Record<string, WorkerRecord> = {}
  for (const [id, raw] of Object.entries(source.workers as Record<string, unknown>)) {
    if (!ID.test(id) || typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid Pi worker ledger entry')
    const record = raw as Record<string, unknown>
    if (!Number.isSafeInteger(record.pid) || Number(record.pid) < 1 || !Number.isSafeInteger(record.generation) || Number(record.generation) < 1 || typeof record.startTimeTicks !== 'string' || !/^\d+$/.test(record.startTimeTicks)) throw new Error('Invalid Pi worker ledger entry')
    workers[id] = { pid: Number(record.pid), generation: Number(record.generation), startTimeTicks: record.startTimeTicks }
  }
  return { schemaVersion: 1, workers }
}

async function processStartTime(pid: number): Promise<string | null> {
  if (process.platform !== 'linux') return null
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const closing = stat.lastIndexOf(') ')
    if (closing < 0) throw new Error('Invalid Linux process stat')
    const fieldsAfterComm = stat.slice(closing + 2).trim().split(/\s+/)
    const startTime = fieldsAfterComm[19]
    if (!startTime || !/^\d+$/.test(startTime)) throw new Error('Invalid Linux process start time')
    return startTime
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function processGroupExists(pid: number): boolean {
  try { process.kill(-pid, 0); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

export class PiWorkerLedger {
  private readonly primary: string
  private readonly backup: string
  private tail = Promise.resolve()

  constructor(runtimeStateRoot: string) {
    this.primary = resolve(runtimeStateRoot, 'workers.json')
    this.backup = resolve(runtimeStateRoot, 'workers.json.bak')
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private async read(): Promise<WorkerLedgerFile> {
    return (await readAtomicJson(this.primary, this.backup, validate))?.value ?? { schemaVersion: 1, workers: {} }
  }

  register(hostSessionId: string, pid: number, generation: number): Promise<void> {
    return this.run(async () => {
      if (process.platform !== 'linux') throw new Error('Durable Pi worker fencing requires Linux')
      const file = await this.read()
      if (file.workers[hostSessionId]) throw new Error('Pi worker ledger already has this session')
      const startTimeTicks = await processStartTime(pid)
      if (!startTimeTicks) throw new Error('Pi worker exited before durable registration')
      file.workers[hostSessionId] = { pid, generation, startTimeTicks }
      await writeAtomicJson(this.primary, this.backup, file, validate)
    })
  }

  remove(hostSessionId: string, generation: number): Promise<void> {
    return this.run(async () => {
      const file = await this.read()
      const record = file.workers[hostSessionId]
      if (!record) return
      if (record.generation !== generation) throw new Error('Pi worker generation changed before ledger removal')
      if (process.platform === 'linux' && processGroupExists(record.pid)) throw new Error('Pi worker process group is still alive')
      delete file.workers[hostSessionId]
      await writeAtomicJson(this.primary, this.backup, file, validate)
    })
  }

  async has(hostSessionId: string): Promise<boolean> { return (await this.read()).workers[hostSessionId] !== undefined }
  async sessionIds(): Promise<string[]> { return Object.keys((await this.read()).workers) }

  forceDispose(hostSessionId: string): Promise<void> {
    return this.run(async () => {
      const file = await this.read()
      const record = file.workers[hostSessionId]
      if (!record) return
      if (process.platform !== 'linux') throw new Error('Durable Pi worker fencing requires Linux')
      const currentStart = await processStartTime(record.pid)
      if (currentStart !== null && currentStart !== record.startTimeTicks) throw new Error('Pi worker PID identity changed; refusing to signal an unrelated process')
      if (processGroupExists(record.pid)) {
        try { process.kill(-record.pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
        const deadline = Date.now() + 5_000
        while (processGroupExists(record.pid) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 25))
        if (processGroupExists(record.pid)) throw new Error('Pi worker process group could not be fenced')
      }
      delete file.workers[hostSessionId]
      await writeAtomicJson(this.primary, this.backup, file, validate)
    })
  }
}
