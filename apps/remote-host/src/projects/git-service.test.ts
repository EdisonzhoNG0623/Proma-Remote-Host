import { describe, expect, test } from 'bun:test'
import { buildNativeGitPlan, GitService, type BoundedProcessRunner } from './git-service.js'
import type { RegisteredProject } from './project-registry.js'

const project: RegisteredProject = { id: 'prj_test', name: 'alpha' }

describe('restricted Git status/diff service', () => {
  test('uses only the native dirfd helper with fixed operations and a sanitized environment', () => {
    const status = buildNativeGitPlan('/trusted/proma-path-guard', '/opt/ai/projects', project, 'status')
    expect(status.executable).toBe('/trusted/proma-path-guard')
    expect(status.args).toEqual(['git-status', '/opt/ai/projects', 'alpha'])
    expect(status.shell).toBe(false)
    expect(status.env.HOME).toBe('/nonexistent')
    expect(status.env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(Object.keys(status.env).every((key) => !key.startsWith('GIT_') || ['GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'GIT_OPTIONAL_LOCKS'].includes(key))).toBe(true)
    const diff = buildNativeGitPlan('/trusted/proma-path-guard', '/opt/ai/projects', project, 'diff', 'src/index.ts')
    expect(diff.args).toEqual(['git-diff', '/opt/ai/projects', 'alpha', 'src/index.ts'])
    expect(() => buildNativeGitPlan('/trusted/proma-path-guard', '/opt/ai/projects', project, 'diff', '../escape')).toThrow()
  })

  test('bounds output and maps helper results without exposing internal paths', async () => {
    const calls: unknown[] = []
    const runner: BoundedProcessRunner = { run: async (plan) => { calls.push(plan); return { stdout: Buffer.from('1 .M N... 100644 100644 100644 a b file.txt\0'), stderr: Buffer.alloc(0), exitCode: 0 } } }
    const registry = {
      projectRoot: '/opt/ai/projects',
      get: (id: string) => id === project.id ? project : (() => { throw new Error('missing') })(),
    }
    const git = new GitService(registry, '/trusted/proma-path-guard', runner)
    const result = await git.status(project.id)
    expect(result.porcelainV2).toContain('file.txt')
    expect(JSON.stringify(result)).not.toContain('/opt/ai/projects')
    expect(calls).toHaveLength(1)
  })
})
