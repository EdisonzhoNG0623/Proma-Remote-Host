import type { BoundedProcessPlan, BoundedProcessRunner } from './bounded-process.js'
import { defaultBoundedProcessRunner } from './bounded-process.js'
import { parseProjectName, parseRelativeProjectPath, ProjectServiceError } from './path-policy.js'
import type { ProjectRegistry, RegisteredProject } from './project-registry.js'

export type { BoundedProcessRunner } from './bounded-process.js'

const GIT_ENV = Object.freeze({
  HOME: '/nonexistent',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  PATH: '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
})

export function buildNativeGitPlan(
  helperPath: string,
  projectRoot: string,
  project: RegisteredProject,
  operation: 'status' | 'diff',
  rawPath?: unknown,
): BoundedProcessPlan {
  const projectName = parseProjectName(project.name)
  const args = operation === 'status'
    ? ['git-status', projectRoot, projectName]
    : ['git-diff', projectRoot, projectName, ...(rawPath === undefined ? [] : [parseRelativeProjectPath(rawPath)])]
  return {
    executable: helperPath,
    args,
    env: { ...GIT_ENV },
    shell: false,
    timeoutMs: 15_000,
    maxStdoutBytes: 2 * 1024 * 1024,
    maxStderrBytes: 64 * 1024,
  }
}

function strictOutput(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {
    throw new ProjectServiceError('git_failed', 502, 'Git returned invalid UTF-8')
  }
}

export class GitService {
  constructor(
    private readonly registry: Pick<ProjectRegistry, 'projectRoot' | 'get'>,
    private readonly helperPath: string,
    private readonly runner: BoundedProcessRunner = defaultBoundedProcessRunner,
  ) {}

  private async run(projectId: string, operation: 'status' | 'diff', path?: unknown): Promise<string> {
    const project = this.registry.get(projectId)
    let result
    try { result = await this.runner.run(buildNativeGitPlan(this.helperPath, this.registry.projectRoot, project, operation, path)) } catch (error) {
      const message = error instanceof Error ? error.message : 'Git process failed'
      if (message.includes('timed out')) throw new ProjectServiceError('git_failed', 504, 'Git operation timed out')
      if (message.includes('exceeded limit')) throw new ProjectServiceError('git_failed', 413, 'Git output exceeded limit')
      throw error
    }
    if (result.exitCode !== 0) throw new ProjectServiceError('git_failed', 422, strictOutput(result.stderr).slice(0, 4096) || 'Git operation failed')
    return strictOutput(result.stdout)
  }

  async status(projectId: string): Promise<{ porcelainV2: string }> {
    return { porcelainV2: await this.run(projectId, 'status') }
  }

  async diff(projectId: string, path?: unknown): Promise<{ patch: string }> {
    return { patch: await this.run(projectId, 'diff', path) }
  }
}
