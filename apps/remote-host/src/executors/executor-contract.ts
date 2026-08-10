import type { RemoteRuntimeKind } from '@proma/remote-host-protocol'

export type ExecutorMethod =
  | 'runtime.probe'
  | 'session.create'
  | 'session.resume'
  | 'turn.submit'
  | 'turn.interrupt'
  | 'interaction.respond'
  | 'session.snapshot'
  | 'session.dispose'
  | 'session.forceDispose'

const EXECUTOR_METHODS = new Set<ExecutorMethod>([
  'runtime.probe',
  'session.create',
  'session.resume',
  'turn.submit',
  'turn.interrupt',
  'interaction.respond',
  'session.snapshot',
  'session.dispose',
  'session.forceDispose',
])

export interface ExecutorHello {
  type: 'executor.hello'
  protocolVersion: 1
  runtimeKind: RemoteRuntimeKind
  workerGeneration: number
  pid: number
  claimedUid: number
  nonce: string
}

export interface ExecutorRequest {
  type: 'executor.request'
  requestId: string
  method: ExecutorMethod
  payload: Record<string, unknown>
}

export interface ExecutorResponse {
  type: 'executor.response'
  requestId: string
  ok: boolean
  payload?: Record<string, unknown>
  error?: { code: string; message: string }
}

/** A request-scoped notification. The server assigns sequence numbers. */
export interface ExecutorEvent {
  type: 'executor.event'
  requestId: string
  sequence: number
  hostSessionId: string
  turnId: string
  workerGeneration: number
  event: Record<string, unknown>
}

export interface ExecutorStreamEventInput {
  hostSessionId: string
  turnId: string
  workerGeneration: number
  event: Record<string, unknown>
}

export type ExecutorMessage = ExecutorHello | ExecutorRequest | ExecutorResponse | ExecutorEvent

export interface PeerCredentials {
  uid: number
  pid?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRuntimeKind(value: unknown): value is RemoteRuntimeKind {
  return value === 'pi' || value === 'claude-code' || value === 'codex'
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)
}

export function decodeExecutorMessage(value: unknown): ExecutorMessage {
  if (!isRecord(value) || typeof value.type !== 'string') throw new Error('Invalid executor message')
  if (value.type === 'executor.hello') {
    if (value.protocolVersion !== 1 || !isRuntimeKind(value.runtimeKind) || !Number.isInteger(value.workerGeneration) || Number(value.workerGeneration) < 0 || !Number.isInteger(value.pid) || Number(value.pid) < 1 || !Number.isInteger(value.claimedUid) || Number(value.claimedUid) < 0 || typeof value.nonce !== 'string' || value.nonce.length < 16 || value.nonce.length > 200) {
      throw new Error('Invalid executor hello')
    }
    return {
      type: 'executor.hello', protocolVersion: 1, runtimeKind: value.runtimeKind,
      workerGeneration: Number(value.workerGeneration), pid: Number(value.pid), claimedUid: Number(value.claimedUid), nonce: value.nonce,
    }
  }
  if (value.type === 'executor.request') {
    if (!validIdentifier(value.requestId) || !EXECUTOR_METHODS.has(value.method as ExecutorMethod) || !isRecord(value.payload)) throw new Error('Invalid executor request')
    return { type: 'executor.request', requestId: value.requestId, method: value.method as ExecutorMethod, payload: value.payload }
  }
  if (value.type === 'executor.response') {
    if (!validIdentifier(value.requestId) || typeof value.ok !== 'boolean') throw new Error('Invalid executor response')
    const payload = value.payload === undefined ? undefined : isRecord(value.payload) ? value.payload : undefined
    const error = isRecord(value.error) && validIdentifier(value.error.code) && typeof value.error.message === 'string' && value.error.message.length <= 2_000
      ? { code: value.error.code, message: value.error.message }
      : undefined
    if (value.payload !== undefined && !payload) throw new Error('Invalid executor response payload')
    if (value.error !== undefined && !error) throw new Error('Invalid executor response error')
    if (value.ok && error !== undefined) throw new Error('Successful executor response cannot contain an error')
    if (!value.ok && !error) throw new Error('Failed executor response requires an error')
    return { type: 'executor.response', requestId: value.requestId, ok: value.ok, payload, error }
  }
  if (value.type === 'executor.event') {
    if (!validIdentifier(value.requestId) || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 1 || !validIdentifier(value.hostSessionId) || !validIdentifier(value.turnId) || !Number.isSafeInteger(value.workerGeneration) || Number(value.workerGeneration) < 0 || !isRecord(value.event)) throw new Error('Invalid executor event')
    return {
      type: 'executor.event', requestId: value.requestId, sequence: Number(value.sequence),
      hostSessionId: value.hostSessionId, turnId: value.turnId,
      workerGeneration: Number(value.workerGeneration), event: value.event,
    }
  }
  throw new Error('Executor method is outside the allowlist')
}

export interface ExecutorAuthenticationPolicy {
  runtimeKind: RemoteRuntimeKind
  expectedExecutorUid?: number
  controlUid: number
  unsafeDevSameUid: boolean
}

export function authenticateExecutorHello(
  hello: ExecutorHello,
  peerCredentials: PeerCredentials | null,
  policy: ExecutorAuthenticationPolicy,
): void {
  if (hello.runtimeKind !== policy.runtimeKind) throw new Error('Executor runtime kind mismatch')
  if (policy.unsafeDevSameUid) {
    if (policy.expectedExecutorUid !== undefined) throw new Error('Unsafe same-UID mode cannot claim a distinct executor UID')
    if (!peerCredentials || peerCredentials.uid !== policy.controlUid || hello.claimedUid !== policy.controlUid) throw new Error('Unsafe development peer UID mismatch')
    return
  }
  if (policy.expectedExecutorUid === undefined) throw new Error('Production executor UID is not configured')
  if (policy.expectedExecutorUid === policy.controlUid) throw new Error('Production executor and control UIDs must differ')
  if (!peerCredentials) throw new Error('Production peer credentials unavailable')
  if (peerCredentials.uid !== policy.expectedExecutorUid || hello.claimedUid !== peerCredentials.uid) throw new Error('Production executor peer UID mismatch')
  if (peerCredentials.pid !== undefined && peerCredentials.pid !== hello.pid) throw new Error('Production executor peer PID mismatch')
}
