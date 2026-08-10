import {
  decodeCreateRemoteSessionInput,
  decodeRemoteTurnRequest,
  decodeRespondToRemoteInteractionInput,
  RemoteHostContractError,
  type RemoteRuntimeKind,
} from '@proma/remote-host-protocol'
import type { BlobStore } from '../attachments/blob-store.js'
import { BlobStoreError } from '../attachments/blob-store.js'
import { InteractionBrokerError } from '../interactions/interaction-broker.js'
import type { BoundedAuthorizedRequest, BoundedHttpResponder } from '../server/router.js'
import { SessionCoordinatorError, type SessionCoordinator } from './session-coordinator.js'
import { SessionStoreCorruptionError } from './session-store.js'

interface SessionRouteDependencies {
  coordinator: Pick<SessionCoordinator, 'listSessions' | 'createSession' | 'getSession' | 'snapshot' | 'turnByClientId' | 'submitTurn' | 'interrupt' | 'respondInteraction'>
  blobs: Pick<BlobStore, 'upload'>
  maximumConcurrentRequests?: number
}

function noBody(request: BoundedAuthorizedRequest): void {
  if (request.body.length > 0) throw new SessionCoordinatorError('unexpected_body', 400, 'Unexpected request body')
}

function jsonObject(request: BoundedAuthorizedRequest, allowedKeys: string[]): Record<string, unknown> {
  if (request.contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new SessionCoordinatorError('unsupported_media_type', 415, 'Expected application/json')
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.body)) as unknown }
  catch { throw new SessionCoordinatorError('invalid_request', 400, 'Invalid UTF-8 JSON body') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new SessionCoordinatorError('invalid_request', 400, 'Expected JSON object')
  const record = value as Record<string, unknown>
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) throw new SessionCoordinatorError('invalid_request', 400, 'Unknown request field')
  return record
}

function runtimeKind(value: string | undefined): RemoteRuntimeKind | undefined {
  if (value === undefined) return undefined
  if (value === 'pi' || value === 'claude-code' || value === 'codex') return value
  throw new SessionCoordinatorError('invalid_request', 400, 'Invalid runtimeKind filter')
}

function segment(value: string): string {
  let decoded: string
  try { decoded = decodeURIComponent(value) } catch { throw new SessionCoordinatorError('invalid_request', 400, 'Invalid path identity') }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(decoded)) throw new SessionCoordinatorError('invalid_request', 400, 'Invalid path identity')
  return decoded
}

function fileNameHeader(value: string | undefined): string {
  if (!value) throw new SessionCoordinatorError('invalid_blob_metadata', 400, 'Missing attachment file name')
  try { return decodeURIComponent(value) } catch { throw new SessionCoordinatorError('invalid_blob_metadata', 400, 'Invalid attachment file name') }
}

export function createSessionRouteHandler(dependencies: SessionRouteDependencies) {
  const maximumConcurrentRequests = dependencies.maximumConcurrentRequests ?? 8
  let active = 0
  return async (request: BoundedAuthorizedRequest, responder: BoundedHttpResponder): Promise<boolean> => {
    const isSessionRoute = request.pathname === '/v1/sessions' || request.pathname === '/v1/blobs' || request.pathname.startsWith('/v1/sessions/') || request.pathname.startsWith('/v1/interactions/')
    if (!isSessionRoute) return false
    if (active >= maximumConcurrentRequests) { responder.json(503, { error: 'session_service_busy' }); return true }
    active += 1
    try {
      if (request.pathname === '/v1/sessions') {
        if (request.method === 'GET') {
          noBody(request)
          responder.json(200, { sessions: await dependencies.coordinator.listSessions(request.principalId, { ...(request.query.projectId ? { projectId: request.query.projectId } : {}), ...(request.query.runtimeKind ? { runtimeKind: runtimeKind(request.query.runtimeKind) } : {}) }) })
          return true
        }
        if (request.method === 'POST') {
          const input = decodeCreateRemoteSessionInput(jsonObject(request, ['projectId', 'runtimeKind', 'adapterMode']))
          responder.json(201, { session: await dependencies.coordinator.createSession(request.principalId, input) })
          return true
        }
        responder.json(405, { error: 'method_not_allowed' }); return true
      }
      if (request.pathname === '/v1/blobs') {
        if (request.method !== 'POST') { responder.json(405, { error: 'method_not_allowed' }); return true }
        const sessionId = request.headers['x-proma-session-id']
        const sha256 = request.headers['x-proma-sha256']
        const mimeType = request.contentType?.split(';', 1)[0]?.trim()
        if (!sessionId || !sha256 || !mimeType) throw new SessionCoordinatorError('invalid_blob_metadata', 400, 'Missing attachment headers')
        const blob = await dependencies.blobs.upload({ principalId: request.principalId, sessionId, name: fileNameHeader(request.headers['x-proma-file-name']), mimeType, bytes: request.body, sha256 })
        responder.json(201, { blob }); return true
      }
      const interactionMatch = /^\/v1\/interactions\/([A-Za-z0-9_-]{1,200})\/respond$/.exec(request.pathname)
      if (interactionMatch) {
        if (request.method !== 'POST') { responder.json(405, { error: 'method_not_allowed' }); return true }
        const response = await dependencies.coordinator.respondInteraction(request.principalId, interactionMatch[1]!, decodeRespondToRemoteInteractionInput(jsonObject(request, ['workerGeneration', 'status', 'optionId', 'answer'])))
        responder.json(response.status === 'stale' ? 409 : 200, response)
        return true
      }
      const match = /^\/v1\/sessions\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:\/(snapshot|turns|interrupt|turns\/by-client-id\/([^/]+)))?$/.exec(request.pathname)
      if (!match) { responder.json(404, { error: 'not_found' }); return true }
      const sessionId = match[1]!
      const operation = match[2]
      if (!operation && request.method === 'GET') { noBody(request); responder.json(200, { session: await dependencies.coordinator.getSession(request.principalId, sessionId) }); return true }
      if (operation === 'snapshot' && request.method === 'GET') { noBody(request); responder.json(200, await dependencies.coordinator.snapshot(request.principalId, sessionId)); return true }
      if (operation?.startsWith('turns/by-client-id/') && request.method === 'GET') {
        noBody(request)
        const turn = await dependencies.coordinator.turnByClientId(request.principalId, sessionId, segment(match[3]!))
        if (!turn) { responder.json(404, { error: 'turn_not_found' }); return true }
        responder.json(200, turn); return true
      }
      if (operation === 'turns' && request.method === 'POST') {
        responder.json(202, await dependencies.coordinator.submitTurn(request.principalId, sessionId, decodeRemoteTurnRequest(jsonObject(request, ['clientTurnId', 'requestDigest', 'text', 'attachments']))))
        return true
      }
      if (operation === 'interrupt' && request.method === 'POST') { noBody(request); responder.json(202, await dependencies.coordinator.interrupt(request.principalId, sessionId)); return true }
      responder.json(405, { error: 'method_not_allowed' }); return true
    } catch (error) {
      if (error instanceof SessionCoordinatorError || error instanceof BlobStoreError || error instanceof InteractionBrokerError) { responder.json(error.statusCode, { error: error.code }); return true }
      if (error instanceof RemoteHostContractError) { responder.json(400, { error: 'invalid_request' }); return true }
      if (error instanceof SessionStoreCorruptionError) { responder.json(500, { error: 'session_store_corrupt' }); return true }
      throw error
    } finally { active -= 1 }
  }
}
