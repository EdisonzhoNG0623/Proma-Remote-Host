import { describe, expect, test } from 'bun:test'
import { InteractionBroker, InteractionBrokerError } from './interaction-broker.js'

const request = {
  sessionId: 'session-a', turnId: 'turn-a', runtimeRequestId: 'native-request-secret', workerGeneration: 7,
  kind: 'question' as const, prompt: 'Choose', options: [{ id: 'yes', label: 'Yes' }],
}

describe('durable interaction broker', () => {
  test('deduplicates runtime requests by session, native request id, and worker generation', async () => {
    const records: unknown[] = []
    const broker = new InteractionBroker({ append: async (record) => { records.push(record) }, now: () => '2026-08-10T00:00:00.000Z' })
    const first = await broker.request(request)
    const second = await broker.request(request)
    expect(second.interactionId).toBe(first.interactionId)
    expect(records).toHaveLength(1)
    expect(JSON.stringify(first)).not.toContain('native-request-secret')
  })

  test('resolves once and returns stale for late or wrong-generation responses', async () => {
    const broker = new InteractionBroker({ append: async () => undefined, now: () => '2026-08-10T00:00:00.000Z' })
    const interaction = await broker.request(request)
    const wrong = await broker.respond(interaction.interactionId, { workerGeneration: 8, status: 'answered', optionId: 'yes' })
    expect(wrong.status).toBe('stale')
    const resolved = await broker.respond(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'yes' })
    expect(resolved.status).toBe('answered')
    expect((await broker.respond(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'yes' })).status).toBe('stale')
    expect(broker.pending('session-a')).toEqual([])
  })

  test('does not replay a crash-uncertain prepared response and stales it on restart', async () => {
    const records: import('../sessions/session-store.js').SessionWalRecord[] = []
    const broker = new InteractionBroker({ append: async (record) => { records.push(record) }, now: () => '2026-08-10T00:00:00.000Z' })
    const interaction = await broker.request(request)
    expect((await broker.prepareResponse(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'yes' })).shouldDeliver).toBe(true)
    const restarted = new InteractionBroker({ append: async (record) => { records.push(record) }, now: () => '2026-08-10T00:00:01.000Z' })
    restarted.hydrate(records)
    expect(await restarted.invalidateSession('session-a')).toEqual([expect.objectContaining({ status: 'stale' })])
    expect((await restarted.respond(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'yes' })).status).toBe('stale')
  })

  test('marks requests from an old worker generation stale and rejects malformed answers', async () => {
    const broker = new InteractionBroker({ append: async () => undefined, now: () => '2026-08-10T00:00:00.000Z' })
    const interaction = await broker.request(request)
    await expect(broker.respond(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'missing' })).rejects.toBeInstanceOf(InteractionBrokerError)
    const invalidated = await broker.invalidateWorker('session-a', 8)
    expect(invalidated.map((item) => item.status)).toEqual(['stale'])
    expect((await broker.respond(interaction.interactionId, { workerGeneration: 7, status: 'answered', optionId: 'yes' })).status).toBe('stale')
  })
})
