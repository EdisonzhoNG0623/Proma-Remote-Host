import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { ProjectChangedEvent, RemoteHostEvent } from '@proma/remote-host-protocol'

type SessionWireEvent = Exclude<RemoteHostEvent, ProjectChangedEvent>
type WithoutEnvelope<T> = T extends SessionWireEvent
  ? Pick<T, Extract<keyof T, 'type' | 'payload' | 'turnId'>>
  : never
export type SessionEventInput = WithoutEnvelope<SessionWireEvent>

interface CursorPayload {
  version: 1
  scope: 'session'
  sessionId: string
  bootId: string
  seq: number
}

interface SessionRing {
  seq: number
  events: SessionWireEvent[]
  listeners: Set<(event: SessionWireEvent) => void>
}

export class SnapshotRequiredError extends Error {
  readonly code = 'snapshot_required'
  constructor(message = 'Session snapshot is required') {
    super(message)
    this.name = 'SnapshotRequiredError'
  }
}

function encodePayload(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export class SessionEventHub {
  private readonly rings = new Map<string, SessionRing>()
  private readonly secret: Buffer
  private readonly maximumReplayEvents: number
  private readonly maximumSessions: number
  private readonly maximumEventBytes: number

  constructor(private readonly options: { bootId: string; secret?: Uint8Array; maximumReplayEvents?: number; maximumSessions?: number; maximumEventBytes?: number }) {
    this.secret = Buffer.from(options.secret ?? randomBytes(32))
    if (this.secret.length < 32) throw new Error('Event cursor secret must be at least 32 bytes')
    this.maximumReplayEvents = options.maximumReplayEvents ?? 2_048
    this.maximumSessions = options.maximumSessions ?? 1_024
    this.maximumEventBytes = options.maximumEventBytes ?? 256 * 1024
    if (!Number.isInteger(this.maximumReplayEvents) || this.maximumReplayEvents < 1) throw new Error('Invalid replay event limit')
  }

  private ring(sessionId: string): SessionRing {
    let ring = this.rings.get(sessionId)
    if (!ring) {
      if (this.rings.size >= this.maximumSessions) throw new Error('Session event hub capacity exceeded')
      ring = { seq: 0, events: [], listeners: new Set() }
      this.rings.set(sessionId, ring)
    }
    return ring
  }

  private cursor(sessionId: string, seq: number): string {
    const encoded = encodePayload({ version: 1, scope: 'session', sessionId, bootId: this.options.bootId, seq })
    const signature = createHmac('sha256', this.secret).update(encoded, 'ascii').digest('base64url')
    return `c1.${encoded}.${signature}`
  }

  private decodeCursor(sessionId: string, cursor: string): CursorPayload {
    try {
      const match = /^c1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(cursor)
      if (!match) throw new Error('format')
      const expected = createHmac('sha256', this.secret).update(match[1]!, 'ascii').digest()
      const actual = Buffer.from(match[2]!, 'base64url')
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error('signature')
      const value = JSON.parse(Buffer.from(match[1]!, 'base64url').toString('utf8')) as Partial<CursorPayload>
      if (value.version !== 1 || value.scope !== 'session' || value.sessionId !== sessionId || value.bootId !== this.options.bootId || !Number.isSafeInteger(value.seq) || Number(value.seq) < 0) throw new Error('binding')
      return value as CursorPayload
    } catch {
      throw new SnapshotRequiredError()
    }
  }

  initialCursor(sessionId: string): string {
    return this.cursor(sessionId, 0)
  }

  tailCursor(sessionId: string): string {
    return this.cursor(sessionId, this.ring(sessionId).seq)
  }

  publish(sessionId: string, input: SessionEventInput): SessionWireEvent {
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > this.maximumEventBytes) throw new Error('Session event exceeds configured limit')
    const ring = this.ring(sessionId)
    ring.seq += 1
    const event = {
      protocolVersion: 1,
      scope: 'session',
      sessionId,
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      cursor: this.cursor(sessionId, ring.seq),
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      type: input.type,
      payload: input.payload,
    } as SessionWireEvent
    ring.events.push(event)
    if (ring.events.length > this.maximumReplayEvents) ring.events.splice(0, ring.events.length - this.maximumReplayEvents)
    for (const listener of [...ring.listeners]) {
      try { listener(event) } catch { ring.listeners.delete(listener) }
    }
    return event
  }

  replay(sessionId: string, cursor: string): SessionWireEvent[] {
    const decoded = this.decodeCursor(sessionId, cursor)
    const ring = this.ring(sessionId)
    if (decoded.seq > ring.seq) throw new SnapshotRequiredError()
    const oldest = ring.events.length === 0 ? ring.seq + 1 : this.sequenceOf(ring.events[0]!)
    if (decoded.seq < oldest - 1) throw new SnapshotRequiredError()
    return ring.events.filter((event) => this.sequenceOf(event) > decoded.seq)
  }

  subscribe(sessionId: string, cursor: string, listener: (event: SessionWireEvent) => void): () => void {
    const ring = this.ring(sessionId)
    const replay = this.replay(sessionId, cursor)
    ring.listeners.add(listener)
    try { for (const event of replay) listener(event) } catch (error) { ring.listeners.delete(listener); throw error }
    return () => { ring.listeners.delete(listener) }
  }

  dispose(sessionId: string): void {
    this.rings.delete(sessionId)
  }

  private sequenceOf(event: SessionWireEvent): number {
    return this.decodeCursor(event.sessionId, event.cursor).seq
  }
}
