import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'
import { assertFixtureIsRedacted, sanitizeFixture, type RuntimeProbeFixture } from '../apps/remote-host/src/runtimes/fixtures/fixture-redaction'

const MAX_OUTPUT_BYTES = 512 * 1024

export interface CommandResult {
  executable: string
  args: string[]
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  error?: string
}

export async function runCommand(executable: string, args: string[], timeoutMs = 15_000): Promise<CommandResult> {
  const path = Bun.which(executable)
  if (!path) {
    return { executable, args, exitCode: null, stdout: '', stderr: '', timedOut: false, error: 'executable_not_found' }
  }

  const process = Bun.spawn([path, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: minimalEnvironment(),
  })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    process.kill()
  }, timeoutMs)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ])
    return {
      executable: basename(path),
      args,
      exitCode,
      stdout: stdout.slice(0, MAX_OUTPUT_BYTES),
      stderr: stderr.slice(0, MAX_OUTPUT_BYTES),
      timedOut,
    }
  } finally {
    clearTimeout(timer)
  }
}

function minimalEnvironment(): Record<string, string> {
  const allowed = ['PATH', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'TMP', 'TEMP', 'LANG', 'LC_ALL']
  return Object.fromEntries(allowed.flatMap((key) => process.env[key] ? [[key, process.env[key] as string]] : []))
}

export async function readJsonIfPresent(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function writeProbeFixture(fixture: RuntimeProbeFixture): Promise<void> {
  const sanitized = sanitizeFixture(fixture) as RuntimeProbeFixture
  assertFixtureIsRedacted(sanitized)
  const output = `${JSON.stringify(sanitized, null, 2)}\n`
  const outputPath = process.env.PROMA_FIXTURE_OUTPUT
  if (outputPath) {
    const absolute = resolve(outputPath)
    await mkdir(dirname(absolute), { recursive: true })
    await writeFile(absolute, output, { encoding: 'utf8', mode: 0o600 })
  }
  process.stdout.write(output)
}

export function baseFixture(runtime: RuntimeProbeFixture['runtime']): Pick<RuntimeProbeFixture, 'schemaVersion' | 'runtime' | 'generatedAt' | 'platform'> {
  return {
    schemaVersion: 1,
    runtime,
    generatedAt: new Date().toISOString(),
    platform: { os: process.platform, arch: process.arch, node: process.version },
  }
}

export function firstVersionLine(result: CommandResult): string | undefined {
  const line = `${result.stdout}\n${result.stderr}`.split(/\r?\n/).map((item) => item.trim()).find(Boolean)
  return line || undefined
}
