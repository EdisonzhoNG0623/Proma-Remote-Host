import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  REMOTE_HOST_SCHEMA_SHA256,
  RemoteHostContractError,
  decodeCreateRemoteSessionInput,
  decodeRemoteBlobUploadResponse,
  decodeRemoteHostError,
  decodeRemoteHostEvent,
  decodeRemoteHostHello,
  decodeRemoteHostTarget,
  decodeRemoteInteractionRequest,
  decodeRemoteInteractionResponse,
  decodeRemoteProjectListResponse,
  decodeRemoteSessionBinding,
  decodeRemoteSessionListResponse,
  decodeSaveRemoteTextFileInput,
  decodeRemoteSnapshotResponse,
  decodeRemoteTurnRequest,
  decodeRemoteTurnStatus,
  decodeRespondToRemoteInteractionInput,
  isRemoteAdapterMode,
  isRemoteRuntimeKind,
} from './index.js'

const digest = REMOTE_HOST_SCHEMA_SHA256
const timestamp = '2026-08-10T00:00:00.000Z'

function validHello(): Record<string, unknown> {
  return {
    protocol: { min: 1, max: 1 },
    hostVersion: '0.1.0',
    protocolSchemaSha256: digest,
    minReaderVersion: '0.1.0',
    instanceId: 'instance-1',
    bootId: 'boot-1',
    platform: { os: 'linux', arch: 'x64', node: '22.22.3' },
    deployment: { mode: 'production', productionReady: true },
    projectRoot: '/opt/ai/projects',
    runtimes: [{
      runtimeKind: 'codex',
      adapterMode: 'codex-app-server',
      version: '0.147.0',
      digest,
      available: true,
      features: { history: true, streaming: true, approvals: true, questions: true, interrupt: true, imageInput: true, fileInput: true },
    }],
    limits: { maxAttachmentBytes: 26214400, maxTurnAttachmentBytes: 41943040, maxTextFileBytes: 5242880, replayEvents: 10000 },
  }
}

function validTurnStatus(): Record<string, unknown> {
  return { clientTurnId: 'client-turn-1', turnId: 'turn-1', state: 'accepted', requestDigest: digest, updatedAt: timestamp }
}

describe('Remote Host v1 contract', () => {
  test('generated contract digest matches the canonical schema bytes', async () => {
    const bytes = await readFile(resolve(import.meta.dir, '../schema/v1/remote-host.schema.json'))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(REMOTE_HOST_SCHEMA_SHA256)
  })

  test('decodes hello, strips unknown fields, and fails closed on project root', () => {
    const hello = decodeRemoteHostHello({ ...validHello(), futureField: true })
    expect(hello.protocol.max).toBe(1)
    expect('futureField' in hello).toBe(false)
    expect(() => decodeRemoteHostHello({ ...validHello(), projectRoot: '/' })).toThrow()
    expect(() => decodeRemoteHostHello({ ...validHello(), deployment: { mode: 'unsafe-dev-same-uid', productionReady: true } })).toThrow()
    const missing = validHello()
    delete missing.bootId
    expect(() => decodeRemoteHostHello(missing)).toThrow()
  })

  test('keeps public target data but strips credential references', () => {
    const target = decodeRemoteHostTarget({
      id: 'target-1',
      name: 'Debian',
      transport: 'ssh',
      ssh: { host: 'debian.lan', port: 22, username: 'ai', remoteHostPort: 43127, identityCredentialRef: 'must-not-cross' },
      hasBearerCredential: true,
      bearerCredentialRef: 'must-not-cross',
    })
    expect(target.ssh.host).toBe('debian.lan')
    expect('identityCredentialRef' in target.ssh).toBe(false)
    expect('bearerCredentialRef' in target).toBe(false)
  })

  test('session binding contains only remote identity fields', () => {
    const binding = decodeRemoteSessionBinding({
      targetId: 'target-1', runtimeKind: 'pi', adapterMode: 'pi-sdk', projectId: 'project-1', hostSessionId: 'session-1',
      cwd: '/local/path', channelId: 'local-channel', credentialRef: 'secret-ref',
    })
    expect(binding).toEqual({ targetId: 'target-1', runtimeKind: 'pi', adapterMode: 'pi-sdk', projectId: 'project-1', hostSessionId: 'session-1' })
  })

  test('session, blob, and interaction endpoint DTOs strip private runtime identity', () => {
    expect(decodeCreateRemoteSessionInput({ projectId: 'prj_1', runtimeKind: 'pi', adapterMode: 'pi-sdk', nativeSessionRef: '/private' })).toEqual({ projectId: 'prj_1', runtimeKind: 'pi', adapterMode: 'pi-sdk' })
    expect(decodeRemoteSessionListResponse({ sessions: [{ hostSessionId: 'session-1', projectId: 'prj_1', runtimeKind: 'pi', adapterMode: 'pi-sdk', state: 'idle', createdAt: timestamp, updatedAt: timestamp, nativeSessionRef: '/private', ownerPrincipalId: 'token' }] })).toEqual({
      sessions: [{ hostSessionId: 'session-1', projectId: 'prj_1', runtimeKind: 'pi', adapterMode: 'pi-sdk', state: 'idle', createdAt: timestamp, updatedAt: timestamp }],
    })
    expect(decodeRemoteBlobUploadResponse({ blob: { blobId: 'blob-1', name: 'a.txt', mimeType: 'text/plain', size: 1, sha256: digest, expiresAt: timestamp, path: '/private' } }).blob).not.toHaveProperty('path')
    expect(decodeRespondToRemoteInteractionInput({ workerGeneration: 2, status: 'denied', nativeRequestId: 'private' })).toEqual({ workerGeneration: 2, status: 'denied' })
  })

  test('event scope is discriminated and project/session fields cannot be mixed', () => {
    const event = decodeRemoteHostEvent({
      protocolVersion: 1, scope: 'session', sessionId: 'session-1', turnId: 'turn-1', cursor: 'opaque-cursor', eventId: 'event-1', occurredAt: timestamp,
      type: 'turn.accepted', payload: validTurnStatus(),
    })
    expect(event.scope).toBe('session')
    expect(() => decodeRemoteHostEvent({ ...event, scope: 'project', projectId: 'project-1' })).toThrow()
    const project = decodeRemoteHostEvent({
      protocolVersion: 1, scope: 'project', projectId: 'project-1', cursor: 'project-cursor', eventId: 'event-2', occurredAt: timestamp,
      type: 'project.changed', payload: { paths: ['src/index.ts'], overflow: false },
    })
    expect(project.scope).toBe('project')
  })

  test('snapshot carries its atomic tail cursor', () => {
    const response = decodeRemoteSnapshotResponse({
      snapshot: {
        schemaVersion: 1,
        minReaderVersion: '0.1.0',
        sessionId: 'session-1',
        runtimeKind: 'claude-code',
        projectId: 'project-1',
        items: [],
        pendingInteractions: [],
        turns: [validTurnStatus()],
        updatedAt: timestamp,
      },
      tailCursor: 'opaque-tail-cursor',
    })
    expect(response.tailCursor).toBe('opaque-tail-cursor')
    expect(() => decodeRemoteSnapshotResponse({ snapshot: response.snapshot })).toThrow()
  })

  test('decodes turn, interaction, and error DTOs', () => {
    expect(decodeRemoteTurnRequest({ clientTurnId: 'client-turn-1', requestDigest: digest, text: 'hello', attachments: [] }).attachments).toEqual([])
    expect(decodeRemoteTurnStatus(validTurnStatus()).state).toBe('accepted')
    const interaction = decodeRemoteInteractionRequest({
      interactionId: 'interaction-1', sessionId: 'session-1', turnId: 'turn-1', workerGeneration: 2,
      kind: 'question', prompt: 'Choose', options: [{ id: 'a', label: 'A' }], requestedAt: timestamp,
    })
    expect(interaction.workerGeneration).toBe(2)
    expect(decodeRemoteInteractionResponse({ interactionId: 'interaction-1', workerGeneration: 2, status: 'answered', answer: 'A', respondedAt: timestamp }).status).toBe('answered')
    expect(decodeRemoteHostError({ code: 'runtime_incompatible', message: 'Mismatch', retryable: false, unknown: true })).toEqual({ code: 'runtime_incompatible', message: 'Mismatch', retryable: false })
  })

  test('decodes project, text-save, and Git DTO surfaces without leaking roots', () => {
    expect(decodeRemoteProjectListResponse({ projects: [{ id: 'prj_1', name: 'alpha', rootPath: '/escape' }], rootPath: '/escape' })).toEqual({ projects: [{ id: 'prj_1', name: 'alpha' }] })
    expect(decodeSaveRemoteTextFileInput({ path: 'src/index.ts', text: 'next', ifMatchSha256: 'a'.repeat(64), rootPath: '/escape' })).toEqual({
      path: 'src/index.ts', text: 'next', ifMatchSha256: 'a'.repeat(64),
    })
    expect(() => decodeSaveRemoteTextFileInput({ path: 'x', text: 'x', ifMatchSha256: 'bad' })).toThrow(RemoteHostContractError)
  })

  test('runtime and adapter guards reject retired or unknown values', () => {
    expect(isRemoteRuntimeKind('claude-code')).toBe(true)
    expect(isRemoteRuntimeKind('claude')).toBe(false)
    expect(isRemoteAdapterMode('codex-app-server')).toBe(true)
    expect(isRemoteAdapterMode('codex-exec')).toBe(false)
  })
})
