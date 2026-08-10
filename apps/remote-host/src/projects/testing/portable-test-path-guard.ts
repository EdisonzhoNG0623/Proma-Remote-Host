import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { GuardedReadResult, GuardedWriteResult, ProjectPathGuard, ProjectTreeEntry } from '../path-guard.js'
import { parseProjectName, parseRelativeProjectPath, ProjectServiceError } from '../path-policy.js'

function unsafe(message: string): never {
  throw new ProjectServiceError('unsafe_path', 400, message)
}

async function safeExistingPath(root: string, project: string, relative?: string): Promise<string> {
  parseProjectName(project)
  const rootPath = resolve(root)
  const projectPath = join(rootPath, project)
  const projectInfo = await lstat(projectPath).catch(() => unsafe('Project path is unavailable'))
  if (projectInfo.isSymbolicLink() || !projectInfo.isDirectory()) unsafe('Project path is unsafe')
  let current = projectPath
  if (relative) {
    for (const segment of parseRelativeProjectPath(relative).split('/')) {
      current = join(current, segment)
      const info = await lstat(current).catch(() => unsafe('Path is unavailable'))
      if (info.isSymbolicLink()) unsafe('Symlinks are not allowed')
    }
  }
  return current
}

export class PortableTestPathGuard implements ProjectPathGuard {
  async listProjects(projectRoot: string): Promise<string[]> {
    const root = resolve(projectRoot)
    const info = await lstat(root)
    if (info.isSymbolicLink() || !info.isDirectory()) unsafe('Project root is unsafe')
    const projects: string[] = []
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      projects.push(parseProjectName(entry.name))
    }
    return projects.sort()
  }

  async createProject(projectRoot: string, projectName: string): Promise<void> {
    parseProjectName(projectName)
    const root = resolve(projectRoot)
    const info = await lstat(root)
    if (info.isSymbolicLink() || !info.isDirectory()) unsafe('Project root is unsafe')
    try { await mkdir(join(root, projectName), { mode: 0o775 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ProjectServiceError('project_exists', 409, 'Project already exists')
      throw error
    }
  }

  async listTree(projectRoot: string, projectName: string, maximumEntries: number): Promise<ProjectTreeEntry[]> {
    const projectPath = await safeExistingPath(projectRoot, projectName)
    const entries: ProjectTreeEntry[] = []
    const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
      if (depth > 64) unsafe('Directory depth exceeds limit')
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name
        parseRelativeProjectPath(relativePath)
        const fullPath = join(directory, entry.name)
        const info = await lstat(fullPath)
        if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) unsafe('Special filesystem entries are not allowed')
        entries.push({ path: relativePath, kind: info.isDirectory() ? 'directory' : 'file' })
        if (entries.length > maximumEntries) throw new ProjectServiceError('tree_too_large', 413, 'Project tree exceeds entry limit')
        if (info.isDirectory()) await visit(fullPath, relativePath, depth + 1)
      }
    }
    await visit(projectPath, '', 0)
    return entries.sort((a, b) => a.path.localeCompare(b.path))
  }

  async projectGeneration(projectRoot: string, projectName: string, maximumEntries: number): Promise<string> {
    const hash = createHash('sha256')
    for (const entry of await this.listTree(projectRoot, projectName, maximumEntries)) {
      const info = await lstat(await safeExistingPath(projectRoot, projectName, entry.path))
      hash.update(JSON.stringify([entry.kind, entry.path, info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]))
    }
    return hash.digest('hex')
  }

  async readFile(projectRoot: string, projectName: string, relativePath: string, maximumBytes: number): Promise<GuardedReadResult> {
    const path = await safeExistingPath(projectRoot, projectName, relativePath)
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) throw new ProjectServiceError('not_regular_file', 400, 'Only regular files may be read')
    if (info.size > maximumBytes) throw new ProjectServiceError('file_too_large', 413, 'File exceeds size limit')
    return { bytes: await readFile(path), mode: info.mode & 0o7777 }
  }

  async writeFile(projectRoot: string, projectName: string, relativePath: string, bytes: Buffer, ifMatchSha256: string, maximumBytes: number): Promise<GuardedWriteResult> {
    if (bytes.length > maximumBytes) throw new ProjectServiceError('file_too_large', 413, 'File exceeds size limit')
    const path = await safeExistingPath(projectRoot, projectName, relativePath)
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink()) throw new ProjectServiceError('not_regular_file', 400, 'Only regular files may be saved')
    const current = await readFile(path)
    if (createHash('sha256').update(current).digest('hex') !== ifMatchSha256) throw new ProjectServiceError('hash_conflict', 409, 'File changed on the Remote Host')
    const temporary = `${path}.proma-${randomUUID()}.tmp`
    try {
      const handle = await open(temporary, 'wx', info.mode & 0o7777)
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      await chmod(temporary, info.mode & 0o7777)
      await rename(temporary, path)
      const parent = await open(resolve(path, '..'), 'r')
      try { await parent.sync() } catch {} finally { await parent.close() }
    } finally { await unlink(temporary).catch(() => undefined) }
    return { sha256: createHash('sha256').update(bytes).digest('hex'), mode: (await stat(path)).mode & 0o7777 }
  }

  async verifyPath(projectRoot: string, projectName: string, relativePath: string, options: { allowMissingLeaf?: boolean } = {}): Promise<void> {
    try { await safeExistingPath(projectRoot, projectName, relativePath) } catch (error) {
      if (!options.allowMissingLeaf) throw error
      const segments = parseRelativeProjectPath(relativePath).split('/')
      if (segments.length === 1) { await safeExistingPath(projectRoot, projectName); return }
      await safeExistingPath(projectRoot, projectName, segments.slice(0, -1).join('/'))
    }
  }
}
