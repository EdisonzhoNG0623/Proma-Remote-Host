import { describe, expect, test } from 'bun:test'
import { createBoundedProcessRunner, defaultBoundedProcessRunner } from './bounded-process.js'

describe('bounded child process runner', () => {
  test('bounds global child-process concurrency before spawning', async () => {
    const runner = createBoundedProcessRunner(1)
    const plan = { executable: process.execPath, args: ['-e', 'setTimeout(() => {}, 120)'], env: {}, shell: false as const, timeoutMs: 5_000, maxStdoutBytes: 1024, maxStderrBytes: 1024 }
    const startedAt = Date.now()
    await Promise.all([runner.run(plan), runner.run(plan)])
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200)
  })

  test('contains EPIPE when a rejecting helper exits before consuming request input', async () => {
    const result = await defaultBoundedProcessRunner.run({
      executable: process.execPath,
      args: ['-e', 'process.exit(2)'],
      env: {},
      shell: false,
      stdin: Buffer.alloc(1024 * 1024, 0x61),
      timeoutMs: 5_000,
      maxStdoutBytes: 1024,
      maxStderrBytes: 1024,
    })
    expect(result.exitCode).toBe(2)
  })
})
