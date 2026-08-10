import { resolve } from 'node:path'
import { readAtomicJson, writeAtomicJson } from '../../config/atomic-json-store.js'

interface GenerationFile { schemaVersion: 1; generation: number }

function validate(value: unknown): GenerationFile {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Pi generation ledger')
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== 1 || !Number.isSafeInteger(record.generation) || Number(record.generation) < 0) throw new Error('Invalid Pi generation ledger')
  return { schemaVersion: 1, generation: Number(record.generation) }
}

export class PiGenerationStore {
  private tail = Promise.resolve()
  private readonly primary: string
  private readonly backup: string

  constructor(runtimeStateRoot: string) {
    this.primary = resolve(runtimeStateRoot, 'worker-generation.json')
    this.backup = resolve(runtimeStateRoot, 'worker-generation.json.bak')
  }

  next(): Promise<number> {
    const result = this.tail.then(async () => {
      const current = await readAtomicJson(this.primary, this.backup, validate)
      const generation = (current?.value.generation ?? 0) + 1
      if (!Number.isSafeInteger(generation)) throw new Error('Pi worker generation exhausted')
      await writeAtomicJson(this.primary, this.backup, { schemaVersion: 1, generation }, validate)
      return generation
    })
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}
