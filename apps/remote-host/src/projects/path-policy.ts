import { createHash } from 'node:crypto'

export type ProjectErrorCode =
  | 'invalid_project_name'
  | 'invalid_path'
  | 'project_not_found'
  | 'not_found'
  | 'project_exists'
  | 'project_limit'
  | 'unsafe_path'
  | 'not_regular_file'
  | 'file_too_large'
  | 'invalid_utf8'
  | 'hash_conflict'
  | 'tree_too_large'
  | 'native_helper_unavailable'
  | 'git_failed'

export class ProjectServiceError extends Error {
  constructor(readonly code: ProjectErrorCode, readonly statusCode: number, message: string) {
    super(message)
    this.name = 'ProjectServiceError'
  }
}

export function parseProjectName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) || value === '.' || value === '..') {
    throw new ProjectServiceError('invalid_project_name', 400, 'Invalid project name')
  }
  return value
}

export function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

export function parseRelativeProjectPath(value: unknown): string {
  if (typeof value !== 'string' || !isWellFormedUnicode(value) || value.length === 0 || value.length > 4096 || value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new ProjectServiceError('invalid_path', 400, 'Invalid relative project path')
  }
  const segments = value.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || Buffer.byteLength(segment, 'utf8') > 255)) {
    throw new ProjectServiceError('invalid_path', 400, 'Invalid relative project path')
  }
  return segments.join('/')
}

export function opaqueProjectId(instanceId: string, projectName: string): string {
  const digest = createHash('sha256').update(instanceId, 'utf8').update('\0').update(projectName, 'utf8').digest('base64url')
  return `prj_${digest.slice(0, 32)}`
}

export function assertSha256(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new ProjectServiceError('invalid_path', 400, 'Expected a lowercase SHA-256 digest')
  return value
}
