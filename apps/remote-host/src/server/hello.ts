import {
  REMOTE_HOST_PROJECTS_ROOT,
  REMOTE_HOST_SCHEMA_SHA256,
  type RemoteHostHello,
} from '@proma/remote-host-protocol'
import type { HostRuntimeConfig } from '../config/config-store.js'
import { REMOTE_HOST_VERSION } from '../version.js'

export function createRemoteHostHello(
  runtime: HostRuntimeConfig,
  runtimes: RemoteHostHello['runtimes'] = [],
): RemoteHostHello {
  if (process.platform !== 'linux') throw new Error('Remote Host production protocol is Linux-only')
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error(`Unsupported architecture: ${process.arch}`)
  const deployment: RemoteHostHello['deployment'] = runtime.config.deploymentMode === 'production'
    ? { mode: 'production', productionReady: runtime.productionReady }
    : { mode: 'unsafe-dev-same-uid', productionReady: false }
  return {
    protocol: { min: 1, max: 1 },
    hostVersion: REMOTE_HOST_VERSION,
    protocolSchemaSha256: REMOTE_HOST_SCHEMA_SHA256,
    minReaderVersion: '0.1.2',
    instanceId: runtime.config.instanceId,
    bootId: runtime.bootId,
    platform: { os: 'linux', arch: process.arch, node: process.versions.node },
    deployment,
    projectRoot: REMOTE_HOST_PROJECTS_ROOT,
    runtimes,
    limits: {
      maxAttachmentBytes: 25 * 1024 * 1024,
      maxTurnAttachmentBytes: 40 * 1024 * 1024,
      maxTextFileBytes: 5 * 1024 * 1024,
      replayEvents: 10_000,
    },
  }
}
