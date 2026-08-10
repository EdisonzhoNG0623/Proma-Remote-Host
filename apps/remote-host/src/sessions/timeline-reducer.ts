import type { RemoteInteractionRequest, RemoteSessionSnapshot, RemoteSnapshotItem, RemoteTurnStatus } from '@proma/remote-host-protocol'
import type { PublicSessionRecord, SessionWalRecord, TurnPreparedWalRecord } from './session-store.js'

const MAXIMUM_SNAPSHOT_ITEMS = 100_000
const MAXIMUM_SNAPSHOT_TURNS = 10_000

export class TimelineReducer {
  private readonly prepared = new Map<string, TurnPreparedWalRecord>()
  private readonly turns = new Map<string, RemoteTurnStatus>()
  private readonly items = new Map<string, RemoteSnapshotItem>()
  private readonly itemOrder: string[] = []
  private readonly interactions = new Map<string, RemoteInteractionRequest>()
  private readonly resolvedInteractions = new Set<string>()
  private updatedAt: string

  constructor(private readonly session: PublicSessionRecord, records: SessionWalRecord[] = []) {
    this.updatedAt = session.updatedAt
    for (const record of records) this.apply(record)
  }

  apply(record: SessionWalRecord): void {
    this.updatedAt = record.recordedAt
    if (record.type === 'turn.prepared') {
      this.prepared.set(record.turnId, record)
      this.turns.set(record.turnId, {
        clientTurnId: record.clientTurnId, turnId: record.turnId, state: 'prepared', requestDigest: record.requestDigest, updatedAt: record.recordedAt,
      })
      return
    }
    if (record.type === 'turn.state') {
      this.turns.set(record.turnId, {
        clientTurnId: record.clientTurnId, turnId: record.turnId, state: record.state,
        requestDigest: record.requestDigest, updatedAt: record.recordedAt, ...(record.error ? { error: record.error } : {}),
      })
      if (record.state !== 'prepared') {
        const prepared = this.prepared.get(record.turnId)
        if (prepared) this.putItem({ kind: 'user', id: `user_${record.turnId}`, turnId: record.turnId, text: prepared.text })
      }
      return
    }
    if (record.type === 'timeline.final') { this.putItem(record.item); return }
    if (record.type === 'interaction.requested') { this.interactions.set(record.request.interactionId, record.request); return }
    if (record.type === 'interaction.response_prepared' || record.type === 'interaction.resolved') { this.resolvedInteractions.add(record.response.interactionId) }
  }

  private putItem(item: RemoteSnapshotItem): void {
    const existing = this.items.get(item.id)
    if (existing) {
      const existingTurnId = 'turnId' in existing ? existing.turnId : undefined
      const nextTurnId = 'turnId' in item ? item.turnId : undefined
      if (existingTurnId !== nextTurnId || JSON.stringify(existing) !== JSON.stringify(item)) throw new Error('Snapshot item identity collision')
      return
    }
    if (this.itemOrder.length >= MAXIMUM_SNAPSHOT_ITEMS) throw new Error('Session snapshot item capacity exceeded')
    this.itemOrder.push(item.id)
    this.items.set(item.id, item)
  }

  turnByClientId(clientTurnId: string): RemoteTurnStatus | undefined {
    return [...this.turns.values()].find((turn) => turn.clientTurnId === clientTurnId)
  }

  activeTurn(): RemoteTurnStatus | undefined {
    return [...this.turns.values()].find((turn) => !['completed', 'failed', 'interrupted', 'unknown'].includes(turn.state))
  }

  snapshot(): RemoteSessionSnapshot {
    if (this.turns.size > MAXIMUM_SNAPSHOT_TURNS) throw new Error('Session turn capacity exceeded')
    return {
      schemaVersion: 1,
      minReaderVersion: '0.1.0',
      sessionId: this.session.hostSessionId,
      runtimeKind: this.session.runtimeKind,
      projectId: this.session.projectId,
      items: this.itemOrder.map((id) => this.items.get(id)!),
      pendingInteractions: [...this.interactions.values()].filter((request) => !this.resolvedInteractions.has(request.interactionId)),
      turns: [...this.turns.values()],
      updatedAt: this.updatedAt,
    }
  }
}
