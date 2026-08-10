import { randomUUID } from 'node:crypto'
import type { ProjectChangedEvent } from '@proma/remote-host-protocol'
import type { BoundedWebSocketConnection } from '../server/http-server.js'
import type { ProjectChangedBatch } from './project-watcher.js'

export class ProjectEventStream {
  private readonly clients = new Set<BoundedWebSocketConnection>()

  add(connection: BoundedWebSocketConnection): void {
    this.clients.add(connection)
    connection.onClose(() => this.clients.delete(connection))
  }

  publish(batch: ProjectChangedBatch): void {
    const event: ProjectChangedEvent = {
      protocolVersion: 1,
      scope: 'project',
      projectId: batch.projectId,
      cursor: `pc_${randomUUID()}`,
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      type: 'project.changed',
      payload: { paths: batch.paths, overflow: batch.overflow },
    }
    for (const client of this.clients) {
      try { client.sendEvent(event) } catch { this.clients.delete(client); client.close(1013, 'slow_client') }
    }
  }
}
