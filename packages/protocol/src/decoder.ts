import type {
  CreateRemoteProjectInput,
  CreateRemoteProjectResponse,
  CreateRemoteSessionInput,
  CreateRemoteSessionResponse,
  ReadRemoteTextFileInput,
  RemoteGitDiffInput,
  RemoteGitDiffResponse,
  RemoteGitStatusResponse,
  RemoteHostError,
  RemoteHostEvent,
  RemoteHostHello,
  RemoteHostTarget,
  RemoteInteractionRequest,
  RemoteInteractionResponse,
  RemoteBlobUploadResponse,
  RemoteProjectListResponse,
  RemoteProjectTreeResponse,
  RemoteSessionBinding,
  RemoteSessionListResponse,
  RemoteSnapshotResponse,
  RemoteTextFileResponse,
  RemoteTurnRequest,
  RemoteTurnStatus,
  SaveRemoteTextFileInput,
  SaveRemoteTextFileResponse,
  RespondToRemoteInteractionInput,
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

export function decodeRemoteSessionListResponse(value: unknown): RemoteSessionListResponse {
  return decodeRemoteHostDefinition<RemoteSessionListResponse>('RemoteSessionListResponse', value)
}

export function decodeCreateRemoteSessionInput(value: unknown): CreateRemoteSessionInput {
  return decodeRemoteHostDefinition<CreateRemoteSessionInput>('CreateRemoteSessionInput', value)
}

export function decodeCreateRemoteSessionResponse(value: unknown): CreateRemoteSessionResponse {
  return decodeRemoteHostDefinition<CreateRemoteSessionResponse>('CreateRemoteSessionResponse', value)
}

export function decodeRemoteBlobUploadResponse(value: unknown): RemoteBlobUploadResponse {
  return decodeRemoteHostDefinition<RemoteBlobUploadResponse>('RemoteBlobUploadResponse', value)
}

export function decodeRespondToRemoteInteractionInput(value: unknown): RespondToRemoteInteractionInput {
  return decodeRemoteHostDefinition<RespondToRemoteInteractionInput>('RespondToRemoteInteractionInput', value)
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

export function decodeRemoteProjectListResponse(value: unknown): RemoteProjectListResponse {
  return decodeRemoteHostDefinition<RemoteProjectListResponse>('RemoteProjectListResponse', value)
}

export function decodeCreateRemoteProjectInput(value: unknown): CreateRemoteProjectInput {
  return decodeRemoteHostDefinition<CreateRemoteProjectInput>('CreateRemoteProjectInput', value)
}

export function decodeCreateRemoteProjectResponse(value: unknown): CreateRemoteProjectResponse {
  return decodeRemoteHostDefinition<CreateRemoteProjectResponse>('CreateRemoteProjectResponse', value)
}

export function decodeRemoteProjectTreeResponse(value: unknown): RemoteProjectTreeResponse {
  return decodeRemoteHostDefinition<RemoteProjectTreeResponse>('RemoteProjectTreeResponse', value)
}

export function decodeReadRemoteTextFileInput(value: unknown): ReadRemoteTextFileInput {
  return decodeRemoteHostDefinition<ReadRemoteTextFileInput>('ReadRemoteTextFileInput', value)
}

export function decodeRemoteTextFileResponse(value: unknown): RemoteTextFileResponse {
  return decodeRemoteHostDefinition<RemoteTextFileResponse>('RemoteTextFileResponse', value)
}

export function decodeSaveRemoteTextFileInput(value: unknown): SaveRemoteTextFileInput {
  return decodeRemoteHostDefinition<SaveRemoteTextFileInput>('SaveRemoteTextFileInput', value)
}

export function decodeSaveRemoteTextFileResponse(value: unknown): SaveRemoteTextFileResponse {
  return decodeRemoteHostDefinition<SaveRemoteTextFileResponse>('SaveRemoteTextFileResponse', value)
}

export function decodeRemoteGitStatusResponse(value: unknown): RemoteGitStatusResponse {
  return decodeRemoteHostDefinition<RemoteGitStatusResponse>('RemoteGitStatusResponse', value)
}

export function decodeRemoteGitDiffInput(value: unknown): RemoteGitDiffInput {
  return decodeRemoteHostDefinition<RemoteGitDiffInput>('RemoteGitDiffInput', value)
}

export function decodeRemoteGitDiffResponse(value: unknown): RemoteGitDiffResponse {
  return decodeRemoteHostDefinition<RemoteGitDiffResponse>('RemoteGitDiffResponse', value)
}

export function isRemoteRuntimeKind(value: unknown): value is 'pi' | 'claude-code' | 'codex' {
  return value === 'pi' || value === 'claude-code' || value === 'codex'
}

export function isRemoteAdapterMode(value: unknown): value is 'pi-sdk' | 'claude-agent-sdk' | 'codex-app-server' {
  return value === 'pi-sdk' || value === 'claude-agent-sdk' || value === 'codex-app-server'
}
