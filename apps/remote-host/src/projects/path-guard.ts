export interface ProjectTreeEntry {
  path: string
  kind: 'file' | 'directory'
}

export interface GuardedReadResult {
  bytes: Buffer
  mode: number
}

export interface GuardedWriteResult {
  sha256: string
  mode: number
}

export interface ProjectPathGuard {
  listProjects(projectRoot: string): Promise<string[]>
  createProject(projectRoot: string, projectName: string): Promise<void>
  listTree(projectRoot: string, projectName: string, maximumEntries: number): Promise<ProjectTreeEntry[]>
  projectGeneration(projectRoot: string, projectName: string, maximumEntries: number): Promise<string>
  readFile(projectRoot: string, projectName: string, relativePath: string, maximumBytes: number): Promise<GuardedReadResult>
  writeFile(projectRoot: string, projectName: string, relativePath: string, bytes: Buffer, ifMatchSha256: string, maximumBytes: number): Promise<GuardedWriteResult>
  verifyPath(projectRoot: string, projectName: string, relativePath: string, options?: { allowMissingLeaf?: boolean }): Promise<void>
}
