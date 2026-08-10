import {
  decodeCreateRemoteProjectInput,
  decodeReadRemoteTextFileInput,
  decodeRemoteGitDiffInput,
  decodeSaveRemoteTextFileInput,
  RemoteHostContractError,
} from '@proma/remote-host-protocol'
import type { BoundedAuthorizedRequest, BoundedHttpResponder } from '../server/router.js'
import type { FileService } from './file-service.js'
import type { GitService } from './git-service.js'
import { ProjectServiceError } from './path-policy.js'
import type { ProjectRegistry } from './project-registry.js'

interface ProjectRouteDependencies {
  registry: Pick<ProjectRegistry, 'list' | 'create'>
  files: Pick<FileService, 'tree' | 'readText' | 'saveText'>
  git: Pick<GitService, 'status' | 'diff'>
  onProjectCreated?: (projectId: string) => void | Promise<void>
  maximumConcurrentRequests?: number
}

function jsonObject(request: BoundedAuthorizedRequest, allowedKeys: string[], allowEmpty = false): Record<string, unknown> {
  if (allowEmpty && request.body.length === 0) return {}
  if (request.contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new ProjectServiceError('invalid_path', 415, 'Expected application/json')
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body)) } catch { throw new ProjectServiceError('invalid_path', 400, 'Invalid UTF-8 JSON body') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ProjectServiceError('invalid_path', 400, 'Expected a JSON object')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) throw new ProjectServiceError('invalid_path', 400, 'Unknown request field')
  return record
}

function noBody(request: BoundedAuthorizedRequest): void {
  if (request.body.length > 0) throw new ProjectServiceError('invalid_path', 400, 'Unexpected request body')
}

export function createProjectRouteHandler(dependencies: ProjectRouteDependencies) {
  const maximumConcurrentRequests = dependencies.maximumConcurrentRequests ?? 4
  let activeRequests = 0
  return async (request: BoundedAuthorizedRequest, responder: BoundedHttpResponder): Promise<boolean> => {
    if (activeRequests >= maximumConcurrentRequests) { responder.json(503, { error: 'project_service_busy' }); return true }
    activeRequests += 1
    try {
      if (request.pathname === '/v1/projects') {
        if (request.method === 'GET') { noBody(request); responder.json(200, { projects: await dependencies.registry.list() }); return true }
        if (request.method === 'POST') {
          const body = decodeCreateRemoteProjectInput(jsonObject(request, ['name']))
          const project = await dependencies.registry.create(body.name)
          await dependencies.onProjectCreated?.(project.id)
          responder.json(201, { project })
          return true
        }
        responder.json(405, { error: 'method_not_allowed' }); return true
      }
      const match = /^\/v1\/projects\/(prj_[A-Za-z0-9_-]{16,64})\/(tree|files\/read|files|git\/status|git\/diff)$/.exec(request.pathname)
      if (!match) return false
      const [, projectId, operation] = match
      if (operation === 'tree' && request.method === 'GET') {
        noBody(request); responder.json(200, { entries: await dependencies.files.tree(projectId!) }); return true
      }
      if (operation === 'files/read' && request.method === 'POST') {
        const body = decodeReadRemoteTextFileInput(jsonObject(request, ['path'])); responder.json(200, { file: await dependencies.files.readText(projectId!, body.path) }); return true
      }
      if (operation === 'files' && request.method === 'PUT') {
        const body = decodeSaveRemoteTextFileInput(jsonObject(request, ['path', 'text', 'ifMatchSha256']))
        responder.json(200, { file: await dependencies.files.saveText(projectId!, body) })
        return true
      }
      if (operation === 'git/status' && request.method === 'GET') {
        noBody(request); responder.json(200, await dependencies.git.status(projectId!)); return true
      }
      if (operation === 'git/diff' && request.method === 'POST') {
        const body = decodeRemoteGitDiffInput(jsonObject(request, ['path'], true)); responder.json(200, await dependencies.git.diff(projectId!, body.path)); return true
      }
      responder.json(405, { error: 'method_not_allowed' })
      return true
    } catch (error) {
      if (error instanceof ProjectServiceError) { responder.json(error.statusCode, { error: error.code }); return true }
      if (error instanceof RemoteHostContractError) { responder.json(400, { error: 'invalid_request' }); return true }
      throw error
    } finally { activeRequests -= 1 }
  }
}
