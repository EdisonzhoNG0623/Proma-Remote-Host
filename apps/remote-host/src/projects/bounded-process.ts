import { spawn } from 'node:child_process'

export interface BoundedProcessPlan {
  executable: string
  args: string[]
  env: Record<string, string>
  shell: false
  stdin?: Buffer
  timeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
}

export interface BoundedProcessResult {
  stdout: Buffer
  stderr: Buffer
  exitCode: number
}

export interface BoundedProcessRunner {
  run(plan: BoundedProcessPlan): Promise<BoundedProcessResult>
}

function terminateProcessTree(child: ReturnType<typeof spawn>): void {
  if (child.pid && process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); return } catch {}
  }
  child.kill('SIGKILL')
}

export function createBoundedProcessRunner(maximumConcurrentProcesses = 4): BoundedProcessRunner {
  if (!Number.isInteger(maximumConcurrentProcesses) || maximumConcurrentProcesses < 1) throw new Error('Invalid child process concurrency')
  let active = 0
  const waiting: Array<() => void> = []
  const acquire = async (): Promise<() => void> => {
    if (active >= maximumConcurrentProcesses) await new Promise<void>((resolve) => waiting.push(resolve))
    active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      active -= 1
      waiting.shift()?.()
    }
  }

  return {
    async run(plan) {
      const release = await acquire()
      try {
        return await new Promise<BoundedProcessResult>((resolve, reject) => {
          const child = spawn(plan.executable, plan.args, {
            shell: plan.shell,
            env: plan.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32',
          })
          const stdout: Buffer[] = []
          const stderr: Buffer[] = []
          let stdoutBytes = 0
          let stderrBytes = 0
          let settled = false
          const fail = (error: Error) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            terminateProcessTree(child)
            reject(error)
          }
          const timer = setTimeout(() => fail(new Error('Bounded child process timed out')), plan.timeoutMs)
          timer.unref()
          child.stdout.on('data', (chunk: Buffer) => {
            stdoutBytes += chunk.length
            if (stdoutBytes > plan.maxStdoutBytes) return fail(new Error('Bounded child stdout exceeded limit'))
            stdout.push(chunk)
          })
          child.stderr.on('data', (chunk: Buffer) => {
            stderrBytes += chunk.length
            if (stderrBytes > plan.maxStderrBytes) return fail(new Error('Bounded child stderr exceeded limit'))
            stderr.push(chunk)
          })
          child.once('error', fail)
          child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') fail(error) })
          child.once('exit', (exitCode) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({ stdout: Buffer.concat(stdout, stdoutBytes), stderr: Buffer.concat(stderr, stderrBytes), exitCode: exitCode ?? -1 })
          })
          if (plan.stdin) child.stdin.end(plan.stdin)
          else child.stdin.end()
        })
      } finally { release() }
    },
  }
}

export const defaultBoundedProcessRunner = createBoundedProcessRunner(4)
