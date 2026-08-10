import type {
  RemoteHostError,
  RemoteHostEvent,
  RemoteHostHello,
  RemoteHostTarget,
  RemoteInteractionRequest,
  RemoteInteractionResponse,
  RemoteSessionBinding,
  RemoteSnapshotResponse,
  RemoteTurnRequest,
  RemoteTurnStatus,
} from './generated.js'
import { decodeRemoteHostDefinition } from './schema-decoder.js'

export function decodeRemoteHostHello(value: unknown): RemoteHostHello {
  return decodeRemoteHostDefinition<RemoteHostHello>('RemoteHostHello', value)
}

export function decodeRemoteHostTarget(value: unknown): RemoteHostTarget {
  return decodeRemoteHostDefinition<RemoteHostTarget>('RemoteHostTarget', value)
}

export function decodeRemoteSessionBinding(value: unknown): RemoteSessionBinding {
  return decodeRemoteHostDefinition<RemoteSessionBinding>('RemoteSessionBinding', value)
}

export function decodeRemoteSnapshotResponse(value: unknown): RemoteSnapshotResponse {
  return decodeRemoteHostDefinition<RemoteSnapshotResponse>('RemoteSnapshotResponse', value)
}

export function decodeRemoteHostEvent(value: unknown): RemoteHostEvent {
  return decodeRemoteHostDefinition<RemoteHostEvent>('RemoteHostEvent', value)
}

export function decodeRemoteTurnRequest(value: unknown): RemoteTurnRequest {
  return decodeRemoteHostDefinition<RemoteTurnRequest>('RemoteTurnRequest', value)
}

export function decodeRemoteTurnStatus(value: unknown): RemoteTurnStatus {
  return decodeRemoteHostDefinition<RemoteTurnStatus>('RemoteTurnStatus', value)
}

export function decodeRemoteInteractionRequest(value: unknown): RemoteInteractionRequest {
  return decodeRemoteHostDefinition<RemoteInteractionRequest>('RemoteInteractionRequest', value)
}

export function decodeRemoteInteractionResponse(value: unknown): RemoteInteractionResponse {
  return decodeRemoteHostDefinition<RemoteInteractionResponse>('RemoteInteractionResponse', value)
}

export function decodeRemoteHostError(value: unknown): RemoteHostError {
  return decodeRemoteHostDefinition<RemoteHostError>('RemoteHostError', value)
}

export function isRemoteRuntimeKind(value: unknown): value is 'pi' | 'claude-code' | 'codex' {
  return value === 'pi' || value === 'claude-code' || value === 'codex'
}

export function isRemoteAdapterMode(value: unknown): value is 'pi-sdk' | 'claude-agent-sdk' | 'codex-app-server' {
  return value === 'pi-sdk' || value === 'claude-agent-sdk' || value === 'codex-app-server'
}
