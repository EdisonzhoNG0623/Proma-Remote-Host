import { describe, expect, test } from 'bun:test'
import type { PublicSessionRecord, SessionWalRecord } from './session-store.js'
import { TimelineReducer } from './timeline-reducer.js'

const session: PublicSessionRecord = { hostSessionId: 'session-a', projectId: 'prj_alpha', runtimeKind: 'pi', adapterMode: 'pi-sdk', state: 'idle', createdAt: 'now', updatedAt: 'now' }
const base = { schemaVersion: 1 as const, minReaderVersion: '0.1.0', recordedAt: 'now' }

function turnRecords(turnId: string, clientTurnId: string): SessionWalRecord[] {
  const requestDigest = 'a'.repeat(64)
  return [
    { ...base, type: 'turn.prepared', turnId, clientTurnId, requestDigest, text: 'hello', attachments: [] },
    { ...base, type: 'turn.state', turnId, clientTurnId, requestDigest, state: 'accepted' },
    { ...base, type: 'turn.state', turnId, clientTurnId, requestDigest, state: 'dispatching' },
    { ...base, type: 'turn.state', turnId, clientTurnId, requestDigest, state: 'started' },
    { ...base, type: 'timeline.final', turnId, item: { kind: 'assistant', id: 'runtime-item-reused', turnId, text: `answer-${turnId}` } },
    { ...base, type: 'turn.state', turnId, clientTurnId, requestDigest, state: 'completed' },
  ]
}

describe('canonical timeline reducer', () => {
  test('rejects runtime item IDs reused across turns instead of overwriting history', () => {
    expect(() => new TimelineReducer(session, [...turnRecords('turn-a', 'client-a'), ...turnRecords('turn-b', 'client-b')])).toThrow('identity collision')
  })
})
