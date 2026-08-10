import { randomUUID } from 'node:crypto'
import { readAtomicJson, writeAtomicJson } from './atomic-json-store.js'
import {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  DEFAULT_PROJECT_ROOT,
  type HostDeploymentMode,
  type RemoteHostPaths,
} from './paths.js'

export interface HostConfigV1 {
  version: 1
  instanceId: string
  listen: { host: typeof DEFAULT_LISTEN_HOST; port: number }
  projectRoot: typeof DEFAULT_PROJECT_ROOT
  deploymentMode: HostDeploymentMode
  executorUids: Partial<Record<'pi' | 'claude-code' | 'codex', number>>
}

export interface HostRuntimeConfig {
  config: HostConfigV1
  bootId: string
  productionReady: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function validateHostConfig(value: unknown): HostConfigV1 {
  if (!isRecord(value) || value.version !== 1 || typeof value.instanceId !== 'string' || value.instanceId.length === 0) {
    throw new Error('Invalid Remote Host config identity')
  }
  if (!isRecord(value.listen) || value.listen.host !== DEFAULT_LISTEN_HOST || !Number.isInteger(value.listen.port) || Number(value.listen.port) < 1 || Number(value.listen.port) > 65535) {
    throw new Error('Remote Host must listen on 127.0.0.1 with a valid port')
  }
  if (value.projectRoot !== DEFAULT_PROJECT_ROOT) throw new Error('Remote Host project root mismatch')
  if (value.deploymentMode !== 'production' && value.deploymentMode !== 'unsafe-dev-same-uid') throw new Error('Invalid deployment mode')
  if (!isRecord(value.executorUids)) throw new Error('Invalid executor UID map')
  const executorUids: HostConfigV1['executorUids'] = {}
  for (const runtimeKind of ['pi', 'claude-code', 'codex'] as const) {
    const uid = value.executorUids[runtimeKind]
    if (uid !== undefined) {
      if (!Number.isInteger(uid) || Number(uid) < 0) throw new Error(`Invalid executor UID for ${runtimeKind}`)
      executorUids[runtimeKind] = Number(uid)
    }
  }
  return {
    version: 1,
    instanceId: value.instanceId,
    listen: { host: DEFAULT_LISTEN_HOST, port: Number(value.listen.port) },
    projectRoot: DEFAULT_PROJECT_ROOT,
    deploymentMode: value.deploymentMode,
    executorUids,
  }
}

export function createDefaultHostConfig(deploymentMode: HostDeploymentMode = 'production'): HostConfigV1 {
  return {
    version: 1,
    instanceId: randomUUID(),
    listen: { host: DEFAULT_LISTEN_HOST, port: DEFAULT_LISTEN_PORT },
    projectRoot: DEFAULT_PROJECT_ROOT,
    deploymentMode,
    executorUids: {},
  }
}

export interface ProductionReadinessEvidence {
  controlUid: number
  peerCredentialHelperAvailable: boolean
  stateDirectoryOwnershipVerified: boolean
  runtimeSocketsOwnershipVerified: boolean
}

export function isProductionReady(config: HostConfigV1, evidence?: ProductionReadinessEvidence): boolean {
  if (config.deploymentMode !== 'production' || !evidence) return false
  if (!evidence.peerCredentialHelperAvailable || !evidence.stateDirectoryOwnershipVerified || !evidence.runtimeSocketsOwnershipVerified) return false
  const executorUids = ['pi', 'claude-code', 'codex'].map((runtimeKind) => config.executorUids[runtimeKind as keyof typeof config.executorUids])
  return executorUids.every((uid): uid is number => Number.isInteger(uid) && Number(uid) >= 0)
    && new Set(executorUids).size === executorUids.length
    && !executorUids.includes(evidence.controlUid)
}

export async function loadOrCreateHostRuntimeConfig(
  paths: RemoteHostPaths,
  options: { deploymentMode?: HostDeploymentMode } = {},
): Promise<HostRuntimeConfig> {
  const loaded = await readAtomicJson(paths.configPath, paths.configBackupPath, validateHostConfig)
  let config = loaded?.value
  if (!config) {
    config = createDefaultHostConfig(options.deploymentMode)
    await writeAtomicJson(paths.configPath, paths.configBackupPath, config, validateHostConfig)
  } else if (options.deploymentMode && config.deploymentMode !== options.deploymentMode) {
    throw new Error(`Configured deployment mode is ${config.deploymentMode}; refusing implicit change to ${options.deploymentMode}`)
  }
  return { config, bootId: randomUUID(), productionReady: isProductionReady(config) }
}

export async function saveHostConfig(paths: RemoteHostPaths, config: HostConfigV1): Promise<void> {
  await writeAtomicJson(paths.configPath, paths.configBackupPath, validateHostConfig(config), validateHostConfig)
}
