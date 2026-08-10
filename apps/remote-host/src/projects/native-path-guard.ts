import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BoundedProcessPlan, BoundedProcessRunner } from './bounded-process.js'
import { defaultBoundedProcessRunner } from './bounded-process.js'
import type { GuardedReadResult, GuardedWriteResult, ProjectPathGuard, ProjectTreeEntry } from './path-guard.js'
import { parseProjectName, parseRelativeProjectPath, ProjectServiceError } from './path-policy.js'

export type NativePathGuardOperation = 'read' | 'verify' | 'verify-missing-leaf' | 'write'

const HELPER_ENV = Object.freeze({ LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PATH: '/usr/bin:/bin' })

export function defaultNativePathGuardHelperPath(): string {
  return process.env.PROMA_PATH_GUARD_HELPER ?? resolve(dirname(fileURLToPath(import.meta.url)), '../native/path-guard/proma-path-guard')
}

export function nativePathGuardPlan(
  helperPath: string,
  operation: NativePathGuardOperation,
  projectRoot: string,
  rawProjectName: string,
  rawRelativePath: string,
  maximumBytes = 0,
): Pick<BoundedProcessPlan, 'executable' | 'args'> {
  const projectName = parseProjectName(rawProjectName)
  const relativePath = parseRelativeProjectPath(rawRelativePath)
  const args = operation === 'read'
    ? [operation, projectRoot, projectName, relativePath, String(maximumBytes)]
    : operation === 'write'
      ? [operation, projectRoot, projectName, relativePath, String(maximumBytes)]
      : [operation, projectRoot, projectName, relativePath]
  return { executable: helperPath, args }
}

function processPlan(executable: string, args: string[], options: { stdin?: Buffer; maxStdoutBytes?: number } = {}): BoundedProcessPlan {
  return {
    executable,
    args,
    env: { ...HELPER_ENV },
    shell: false,
    stdin: options.stdin,
    timeoutMs: 15_000,
    maxStdoutBytes: options.maxStdoutBytes ?? 2 * 1024 * 1024,
    maxStderrBytes: 16 * 1024,
  }
}

function helperError(stderr: Buffer, exitCode: number): ProjectServiceError {
  const message = new TextDecoder('utf-8', { fatal: false }).decode(stderr).trim()
  const match = /^PROMA_ERROR ([a-z_]+)(?: (.*))?$/.exec(message)
  const code = match?.[1]
  if (code === 'hash_conflict') return new ProjectServiceError('hash_conflict', 409, match?.[2] ?? 'File changed')
  if (code === 'file_too_large') return new ProjectServiceError('file_too_large', 413, match?.[2] ?? 'File too large')
  if (code === 'project_exists') return new ProjectServiceError('project_exists', 409, match?.[2] ?? 'Project exists')
  if (code === 'not_found') return new ProjectServiceError('not_found', 404, match?.[2] ?? 'File not found')
  if (code === 'tree_too_large') return new ProjectServiceError('tree_too_large', 413, match?.[2] ?? 'Tree too large')
  if (code === 'not_regular_file') return new ProjectServiceError('not_regular_file', 400, match?.[2] ?? 'Not a regular file')
  return new ProjectServiceError('unsafe_path', 400, message || `Native path guard failed (${exitCode})`)
}

function strictUtf8(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
    throw new ProjectServiceError('unsafe_path', 400, 'Native helper returned invalid UTF-8')
  }
}

export function decodeTreeRecords(output: Buffer): ProjectTreeEntry[] {
  const records: ProjectTreeEntry[] = []
  let offset = 0
  while (offset < output.length) {
    if (output.length - offset < 5) throw new Error('Native tree output is truncated')
    const kindByte = output[offset]!
    const length = output.readUInt32BE(offset + 1)
    offset += 5
    if (length === 0 || output.length - offset < length) throw new Error('Native tree output is truncated')
    const path = parseRelativeProjectPath(strictUtf8(output.subarray(offset, offset + length)))
    offset += length
    if (kindByte !== 0x64 && kindByte !== 0x66) throw new Error('Native tree output has an invalid kind')
    records.push({ path, kind: kindByte === 0x64 ? 'directory' : 'file' })
  }
  return records
}

async function checkedRun(runner: BoundedProcessRunner, plan: BoundedProcessPlan): Promise<Buffer> {
  let result
  try { result = await runner.run(plan) } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new ProjectServiceError('native_helper_unavailable', 503, 'Linux openat2 helper is unavailable')
    throw error
  }
  if (result.exitCode !== 0) throw helperError(result.stderr, result.exitCode)
  return result.stdout
}

export class NativePathGuard implements ProjectPathGuard {
  constructor(private readonly helperPath = defaultNativePathGuardHelperPath(), private readonly runner: BoundedProcessRunner = defaultBoundedProcessRunner) {}

  private assertLinux(): void {
    if (process.platform !== 'linux') throw new ProjectServiceError('native_helper_unavailable', 503, 'Project file service requires Linux openat2')
  }

  async listProjects(projectRoot: string): Promise<string[]> {
    this.assertLinux()
    const output = await checkedRun(this.runner, processPlan(this.helperPath, ['list-projects', projectRoot]))
    return decodeTreeRecords(output).map((entry) => {
      if (entry.kind !== 'directory' || entry.path.includes('/')) throw new ProjectServiceError('unsafe_path', 500, 'Invalid project registry record')
      return parseProjectName(entry.path)
    }).sort()
  }

  async createProject(projectRoot: string, rawProjectName: string): Promise<void> {
    this.assertLinux()
    await checkedRun(this.runner, processPlan(this.helperPath, ['create-project', projectRoot, parseProjectName(rawProjectName)]))
  }

  async listTree(projectRoot: string, rawProjectName: string, maximumEntries: number): Promise<ProjectTreeEntry[]> {
    this.assertLinux()
    const projectName = parseProjectName(rawProjectName)
    const output = await checkedRun(this.runner, processPlan(this.helperPath, ['tree', projectRoot, projectName, String(maximumEntries)], { maxStdoutBytes: 30 * 1024 * 1024 }))
    const records = decodeTreeRecords(output)
    if (records.length > maximumEntries) throw new ProjectServiceError('tree_too_large', 413, 'Project tree exceeds entry limit')
    return records
  }

  async projectGeneration(projectRoot: string, rawProjectName: string, maximumEntries: number): Promise<string> {
    this.assertLinux()
    const output = strictUtf8(await checkedRun(this.runner, processPlan(this.helperPath, ['snapshot', projectRoot, parseProjectName(rawProjectName), String(maximumEntries)], { maxStdoutBytes: 128 }))).trim()
    if (!/^[a-f0-9]{64}$/.test(output)) throw new ProjectServiceError('unsafe_path', 500, 'Native snapshot response is invalid')
    return output
  }

  async readFile(projectRoot: string, rawProjectName: string, rawRelativePath: string, maximumBytes: number): Promise<GuardedReadResult> {
    this.assertLinux()
    const { executable, args } = nativePathGuardPlan(this.helperPath, 'read', projectRoot, rawProjectName, rawRelativePath, maximumBytes)
    const output = await checkedRun(this.runner, processPlan(executable, args, { maxStdoutBytes: maximumBytes + 4 }))
    if (output.length < 4) throw new ProjectServiceError('unsafe_path', 500, 'Native read response is truncated')
    return { mode: output.readUInt32BE(0), bytes: output.subarray(4) }
  }

  async writeFile(projectRoot: string, rawProjectName: string, rawRelativePath: string, bytes: Buffer, ifMatchSha256: string, maximumBytes: number): Promise<GuardedWriteResult> {
    this.assertLinux()
    const { executable, args } = nativePathGuardPlan(this.helperPath, 'write', projectRoot, rawProjectName, rawRelativePath, maximumBytes)
    args.push(ifMatchSha256)
    const output = strictUtf8(await checkedRun(this.runner, processPlan(executable, args, { stdin: bytes, maxStdoutBytes: 256 }))).trim()
    const match = /^([a-f0-9]{64}) ([0-7]{1,6})$/.exec(output)
    if (!match) throw new ProjectServiceError('unsafe_path', 500, 'Native write response is invalid')
    return { sha256: match[1]!, mode: Number.parseInt(match[2]!, 8) }
  }

  async verifyPath(projectRoot: string, rawProjectName: string, rawRelativePath: string, options: { allowMissingLeaf?: boolean } = {}): Promise<void> {
    this.assertLinux()
    const operation = options.allowMissingLeaf ? 'verify-missing-leaf' : 'verify'
    const { executable, args } = nativePathGuardPlan(this.helperPath, operation, projectRoot, rawProjectName, rawRelativePath)
    await checkedRun(this.runner, processPlan(executable, args, { maxStdoutBytes: 0 }))
  }
}
