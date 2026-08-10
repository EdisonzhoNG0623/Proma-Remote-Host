import { TokenStore } from '../auth/token-store.js'
import { readAtomicJson } from '../config/atomic-json-store.js'
import { isProductionReady, validateHostConfig } from '../config/config-store.js'
import type { RemoteHostPaths } from '../config/paths.js'
import { REMOTE_HOST_VERSION } from '../version.js'

export interface DoctorResult {
  ok: boolean
  hostVersion: string
  platform: string
  config: 'missing' | 'primary' | 'backup'
  deploymentMode?: 'production' | 'unsafe-dev-same-uid'
  productionReady: boolean
  pairingTokenCount: number
}

export async function runDoctor(paths: RemoteHostPaths): Promise<DoctorResult> {
  const loaded = await readAtomicJson(paths.configPath, paths.configBackupPath, validateHostConfig)
  const pairingTokenCount = await new TokenStore(paths).count()
  return {
    ok: Boolean(loaded),
    hostVersion: REMOTE_HOST_VERSION,
    platform: `${process.platform}-${process.arch}`,
    config: loaded?.source ?? 'missing',
    deploymentMode: loaded?.value.deploymentMode,
    productionReady: loaded ? isProductionReady(loaded.value) : false,
    pairingTokenCount,
  }
}
