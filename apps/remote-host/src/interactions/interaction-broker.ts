import { randomUUID } from 'node:crypto'
import type { RemoteInteractionRequest, RemoteInteractionResponse } from '@proma/remote-host-protocol'
import type { InteractionRequestedWalRecord, InteractionResolvedWalRecord, InteractionResponsePreparedWalRecord, SessionWalRecord } from '../sessions/session-store.js'

export interface RuntimeInteractionRequest {
  sessionId: string
  turnId: string
  runtimeRequestId: string
  workerGeneration: number
  kind: RemoteInteractionRequest['kind']
  prompt: string
  options: RemoteInteractionRequest['options']
}

export interface InteractionResponseInput {
  workerGeneration: number
  status: 'allowed' | 'denied' | 'answered'
  optionId?: string
  answer?: string
}

interface InteractionState {
  runtimeRequestId: string
  request: RemoteInteractionRequest
  preparedResponse?: RemoteInteractionResponse
  response?: RemoteInteractionResponse
}

export interface PreparedInteractionDelivery {
  response: RemoteInteractionResponse
  shouldDeliver: boolean
  runtimeRequestId?: string
  request?: RemoteInteractionRequest
}

export class InteractionBrokerError extends Error {
  constructor(readonly code: string, readonly statusCode: number, message: string) {
    super(message)
    this.name = 'InteractionBrokerError'
  }
}

function key(sessionId: string, runtimeRequestId: string, workerGeneration: number): string {
  return `${sessionId}\0${workerGeneration}\0${runtimeRequestId}`
}

function wellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) { const next = value.charCodeAt(index + 1); if (next < 0xdc00 || next > 0xdfff) return false; index += 1 }
    else if (code >= 0xdc00 && code <= 0xdfff) return false
  }
  return true
}

export class InteractionBroker {
  private readonly byId = new Map<string, InteractionState>()
  private readonly byRuntimeKey = new Map<string, string>()

  constructor(private readonly dependencies: {
    append: (record: InteractionRequestedWalRecord | InteractionResponsePreparedWalRecord | InteractionResolvedWalRecord) => Promise<void>
    now?: () => string
  }) {}

  private now(): string { return this.dependencies.now?.() ?? new Date().toISOString() }

  hydrate(records: SessionWalRecord[]): void {
    for (const record of records) {
      if (record.type === 'interaction.requested') {
        const state: InteractionState = { runtimeRequestId: record.runtimeRequestId, request: record.request }
        this.byId.set(record.request.interactionId, state)
        this.byRuntimeKey.set(key(record.request.sessionId, record.runtimeRequestId, record.request.workerGeneration), record.request.interactionId)
      } else if (record.type === 'interaction.response_prepared') {
        const state = this.byId.get(record.response.interactionId)
        if (state) state.preparedResponse = record.response
      } else if (record.type === 'interaction.resolved') {
        const state = this.byId.get(record.response.interactionId)
        if (state) state.response = record.response
      }
    }
  }

  async request(input: RuntimeInteractionRequest): Promise<RemoteInteractionRequest> {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(input.sessionId) || !/^[A-Za-z0-9_-]{1,200}$/.test(input.turnId) || input.runtimeRequestId.length === 0 || input.runtimeRequestId.length > 16_384 || !Number.isSafeInteger(input.workerGeneration) || input.workerGeneration < 0 || !wellFormed(input.prompt) || input.prompt.length === 0 || input.prompt.length > 10_000 || input.options.length > 100) throw new InteractionBrokerError('invalid_interaction', 400, 'Invalid interaction request')
    const runtimeKey = key(input.sessionId, input.runtimeRequestId, input.workerGeneration)
    const existingId = this.byRuntimeKey.get(runtimeKey)
    if (existingId) return this.byId.get(existingId)!.request
    const optionIds = new Set<string>()
    for (const option of input.options) {
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(option.id) || optionIds.has(option.id) || !wellFormed(option.label) || option.label.length === 0 || option.label.length > 500 || (option.description !== undefined && (!wellFormed(option.description) || option.description.length > 2_000))) throw new InteractionBrokerError('invalid_interaction', 400, 'Invalid interaction option')
      optionIds.add(option.id)
    }
    const request: RemoteInteractionRequest = {
      interactionId: randomUUID(), sessionId: input.sessionId, turnId: input.turnId,
      workerGeneration: input.workerGeneration, kind: input.kind, prompt: input.prompt,
      options: input.options.map((option) => ({ ...option })), requestedAt: this.now(),
    }
    await this.dependencies.append({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'interaction.requested', runtimeRequestId: input.runtimeRequestId, request, recordedAt: this.now() })
    this.byId.set(request.interactionId, { runtimeRequestId: input.runtimeRequestId, request })
    this.byRuntimeKey.set(runtimeKey, request.interactionId)
    return request
  }

  private stale(interactionId: string, workerGeneration: number): RemoteInteractionResponse {
    return { interactionId, workerGeneration, status: 'stale', respondedAt: this.now() }
  }

  private validateResponse(state: InteractionState, interactionId: string, input: InteractionResponseInput): RemoteInteractionResponse {
    if (input.answer !== undefined && (!wellFormed(input.answer) || input.answer.length > 10_000)) throw new InteractionBrokerError('invalid_interaction_response', 400, 'Invalid interaction answer')
    if (input.optionId !== undefined && !state.request.options.some((option) => option.id === input.optionId)) throw new InteractionBrokerError('invalid_interaction_response', 400, 'Unknown interaction option')
    if (state.request.kind === 'question' && input.status === 'answered' && input.optionId === undefined && (input.answer === undefined || input.answer.length === 0)) throw new InteractionBrokerError('invalid_interaction_response', 400, 'Question requires an answer')
    if (state.request.kind !== 'question' && input.status === 'answered') throw new InteractionBrokerError('invalid_interaction_response', 400, 'Approval cannot be answered')
    if (state.request.kind === 'question' && input.status === 'allowed') throw new InteractionBrokerError('invalid_interaction_response', 400, 'Question cannot be allowed')
    return {
      interactionId, workerGeneration: input.workerGeneration, status: input.status,
      ...(input.optionId === undefined ? {} : { optionId: input.optionId }),
      ...(input.answer === undefined ? {} : { answer: input.answer }), respondedAt: this.now(),
    }
  }

  async prepareResponse(interactionId: string, input: InteractionResponseInput): Promise<PreparedInteractionDelivery> {
    const state = this.byId.get(interactionId)
    if (!state) throw new InteractionBrokerError('interaction_not_found', 404, 'Interaction not found')
    if (state.response || state.preparedResponse || state.request.workerGeneration !== input.workerGeneration) return { response: this.stale(interactionId, input.workerGeneration), shouldDeliver: false }
    const response = this.validateResponse(state, interactionId, input)
    await this.dependencies.append({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'interaction.response_prepared', response, recordedAt: this.now() })
    state.preparedResponse = response
    return { response, shouldDeliver: true, runtimeRequestId: state.runtimeRequestId, request: state.request }
  }

  async commitPrepared(interactionId: string): Promise<RemoteInteractionResponse> {
    const state = this.byId.get(interactionId)
    if (!state?.preparedResponse || state.response) throw new InteractionBrokerError('interaction_stale', 409, 'Interaction response is stale')
    await this.dependencies.append({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'interaction.resolved', response: state.preparedResponse, recordedAt: this.now() })
    state.response = state.preparedResponse
    return state.response
  }

  async markStale(interactionId: string): Promise<RemoteInteractionResponse> {
    const state = this.byId.get(interactionId)
    if (!state) throw new InteractionBrokerError('interaction_not_found', 404, 'Interaction not found')
    if (state.response) return this.stale(interactionId, state.request.workerGeneration)
    const response = this.stale(interactionId, state.request.workerGeneration)
    await this.dependencies.append({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'interaction.resolved', response, recordedAt: this.now() })
    state.response = response
    return response
  }

  async respond(interactionId: string, input: InteractionResponseInput): Promise<RemoteInteractionResponse> {
    const prepared = await this.prepareResponse(interactionId, input)
    return prepared.shouldDeliver ? this.commitPrepared(interactionId) : prepared.response
  }

  private async invalidate(predicate: (state: InteractionState) => boolean): Promise<RemoteInteractionResponse[]> {
    const responses: RemoteInteractionResponse[] = []
    for (const state of this.byId.values()) {
      if (state.response || !predicate(state)) continue
      const response = this.stale(state.request.interactionId, state.request.workerGeneration)
      await this.dependencies.append({ schemaVersion: 1, minReaderVersion: '0.1.0', type: 'interaction.resolved', response, recordedAt: this.now() })
      state.response = response
      responses.push(response)
    }
    return responses
  }

  invalidateWorker(sessionId: string, currentGeneration: number): Promise<RemoteInteractionResponse[]> {
    return this.invalidate((state) => state.request.sessionId === sessionId && state.request.workerGeneration !== currentGeneration)
  }

  invalidateSession(sessionId: string): Promise<RemoteInteractionResponse[]> {
    return this.invalidate((state) => state.request.sessionId === sessionId)
  }

  invalidateTurn(sessionId: string, turnId: string): Promise<RemoteInteractionResponse[]> {
    return this.invalidate((state) => state.request.sessionId === sessionId && state.request.turnId === turnId)
  }

  pending(sessionId: string): RemoteInteractionRequest[] {
    return [...this.byId.values()].filter((state) => state.request.sessionId === sessionId && !state.response && !state.preparedResponse).map((state) => state.request)
  }

  requestFor(interactionId: string): RemoteInteractionRequest | undefined {
    return this.byId.get(interactionId)?.request
  }
}
