import { describe, expect, test } from 'bun:test'
import { SessionEventHub, SnapshotRequiredError } from './event-hub.js'

const diagnostic = (message: string) => ({
  type: 'diagnostic' as const,
  payload: { severity: 'info' as const, code: 'test', message },
})

describe('session event hub', () => {
  test('atomically tails from a snapshot cursor without losing a concurrent event', () => {
    const hub = new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 7), maximumReplayEvents: 8 })
    hub.publish('session-a', diagnostic('before'))
    const tailCursor = hub.tailCursor('session-a')
    const after = hub.publish('session-a', diagnostic('after'))
    expect(hub.replay('session-a', tailCursor).map((event) => event.eventId)).toEqual([after.eventId])
  })

  test('fails closed for forged, wrong-session, old-boot, future, and evicted cursors', () => {
    const hub = new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 9), maximumReplayEvents: 2 })
    const cursor = hub.tailCursor('session-a')
    expect(() => hub.replay('session-b', cursor)).toThrow(SnapshotRequiredError)
    expect(() => hub.replay('session-a', `${cursor}x`)).toThrow(SnapshotRequiredError)
    const restarted = new SessionEventHub({ bootId: 'boot-b', secret: Buffer.alloc(32, 9), maximumReplayEvents: 2 })
    expect(() => restarted.replay('session-a', cursor)).toThrow(SnapshotRequiredError)
    hub.publish('session-a', diagnostic('one'))
    hub.publish('session-a', diagnostic('two'))
    hub.publish('session-a', diagnostic('three'))
    expect(() => hub.replay('session-a', cursor)).toThrow(SnapshotRequiredError)
  })

  test('registers replay and live delivery as one synchronous subscription step', () => {
    const hub = new SessionEventHub({ bootId: 'boot-a', secret: Buffer.alloc(32, 3), maximumReplayEvents: 8 })
    const first = hub.publish('session-a', diagnostic('first'))
    const received: string[] = []
    const stop = hub.subscribe('session-a', hub.initialCursor('session-a'), (event) => received.push(event.eventId))
    const second = hub.publish('session-a', diagnostic('second'))
    stop()
    hub.publish('session-a', diagnostic('ignored'))
    expect(received).toEqual([first.eventId, second.eventId])
  })
})
