import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REMOTE_HOST_SCHEMA_SHA256, type RemoteHostHello } from '@proma/remote-host-protocol'
import { TokenStore } from '../auth/token-store.js'
import { loadOrCreateHostRuntimeConfig } from '../config/config-store.js'
import { createRemoteHostPaths } from '../config/paths.js'
import { startRemoteHostHttpServer } from '../server/http-server.js'

export async function startTestServer(options: { onHello?: () => void } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'proma-remote-host-test-'))
  const paths = createRemoteHostPaths({ stateDirectory: directory, runtimeSocketDirectory: join(directory, 'run') })
  const runtime = await loadOrCreateHostRuntimeConfig(paths, { deploymentMode: 'unsafe-dev-same-uid' })
  const tokenStore = new TokenStore(paths)
  const pairing = await tokenStore.pair()
  const hello: RemoteHostHello = {
    protocol: { min: 1, max: 1 }, hostVersion: '0.1.2', protocolSchemaSha256: REMOTE_HOST_SCHEMA_SHA256, minReaderVersion: '0.1.2',
    instanceId: runtime.config.instanceId, bootId: runtime.bootId,
    platform: { os: 'linux', arch: 'x64', node: '22.22.3' },
    deployment: { mode: 'unsafe-dev-same-uid', productionReady: false },
    projectRoot: '/opt/ai/projects', runtimes: [],
    limits: { maxAttachmentBytes: 25 * 1024 * 1024, maxTurnAttachmentBytes: 40 * 1024 * 1024, maxTextFileBytes: 5 * 1024 * 1024, replayEvents: 10000 },
  }
  const server = await startRemoteHostHttpServer({
    host: '127.0.0.1', port: 0, tokenStore,
    getHello: () => { options.onHello?.(); return hello },
  })
  return {
    ...server,
    pairing,
    paths,
    async cleanup() {
      await server.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}
