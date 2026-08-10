import { createHash } from 'node:crypto'
import type { ProjectPathGuard, ProjectTreeEntry } from './path-guard.js'
import { assertSha256, isWellFormedUnicode, parseRelativeProjectPath, ProjectServiceError } from './path-policy.js'
import type { ProjectRegistry } from './project-registry.js'

export const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024
export const MAX_TREE_ENTRIES = 10_000
export const MAX_TREE_RESPONSE_BYTES = 30 * 1024 * 1024

export interface RemoteTextFile {
  path: string
  text: string
  sha256: string
  size: number
}

export interface SaveRemoteTextFileInput {
  path: string
  text: string
  ifMatchSha256: string
}

export class FileService {
  constructor(private readonly registry: Pick<ProjectRegistry, 'projectRoot' | 'get'>, private readonly pathGuard: ProjectPathGuard) {}

  async tree(projectId: string): Promise<ProjectTreeEntry[]> {
    const project = this.registry.get(projectId)
    const entries = await this.pathGuard.listTree(this.registry.projectRoot, project.name, MAX_TREE_ENTRIES)
    if (Buffer.byteLength(JSON.stringify({ entries }), 'utf8') > MAX_TREE_RESPONSE_BYTES) throw new ProjectServiceError('tree_too_large', 413, 'Serialized project tree exceeds response limit')
    return entries
  }

  async readText(projectId: string, rawPath: unknown): Promise<RemoteTextFile> {
    const project = this.registry.get(projectId)
    const path = parseRelativeProjectPath(rawPath)
    const result = await this.pathGuard.readFile(this.registry.projectRoot, project.name, path, MAX_TEXT_FILE_BYTES)
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes) } catch {
      throw new ProjectServiceError('invalid_utf8', 415, 'File is not strict UTF-8 text')
    }
    return { path, text, sha256: createHash('sha256').update(result.bytes).digest('hex'), size: result.bytes.length }
  }

  async saveText(projectId: string, input: SaveRemoteTextFileInput): Promise<{ path: string; sha256: string; size: number }> {
    const project = this.registry.get(projectId)
    const path = parseRelativeProjectPath(input.path)
    const ifMatchSha256 = assertSha256(input.ifMatchSha256)
    if (typeof input.text !== 'string' || !isWellFormedUnicode(input.text)) throw new ProjectServiceError('invalid_utf8', 400, 'Expected well-formed Unicode text')
    const bytes = Buffer.from(input.text, 'utf8')
    if (bytes.length > MAX_TEXT_FILE_BYTES) throw new ProjectServiceError('file_too_large', 413, 'File exceeds 5 MiB')
    const result = await this.pathGuard.writeFile(this.registry.projectRoot, project.name, path, bytes, ifMatchSha256, MAX_TEXT_FILE_BYTES)
    return { path, sha256: result.sha256, size: bytes.length }
  }
}
