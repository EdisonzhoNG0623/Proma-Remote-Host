import { resolve } from 'node:path'

export const DEFAULT_LISTEN_HOST = '127.0.0.1' as const
export const DEFAULT_LISTEN_PORT = 9754 as const
export const DEFAULT_PROJECT_ROOT = '/opt/ai/projects' as const
export const DEFAULT_STATE_DIRECTORY = '/var/lib/proma-remote-host' as const
export const DEFAULT_RUNTIME_SOCKET_DIRECTORY = '/run/proma-remote-host' as const

export type HostDeploymentMode = 'production' | 'unsafe-dev-same-uid'

export interface RemoteHostPaths {
  stateDirectory: string
  configPath: string
  configBackupPath: string
  tokenLedgerDirectory: string
  runtimeSocketDirectory: string
}

export function createRemoteHostPaths(options: { stateDirectory?: string; runtimeSocketDirectory?: string } = {}): RemoteHostPaths {
  const stateDirectory = resolve(options.stateDirectory ?? process.env.PROMA_REMOTE_HOST_STATE_DIR ?? DEFAULT_STATE_DIRECTORY)
  const runtimeSocketDirectory = resolve(options.runtimeSocketDirectory ?? process.env.PROMA_REMOTE_HOST_SOCKET_DIR ?? DEFAULT_RUNTIME_SOCKET_DIRECTORY)
  return {
    stateDirectory,
    configPath: resolve(stateDirectory, 'config.json'),
    configBackupPath: resolve(stateDirectory, 'config.json.bak'),
    tokenLedgerDirectory: resolve(stateDirectory, 'tokens.d'),
    runtimeSocketDirectory,
  }
}

export function executorSocketPath(paths: RemoteHostPaths, runtimeKind: 'pi' | 'claude-code' | 'codex'): string {
  return resolve(paths.runtimeSocketDirectory, `${runtimeKind}.sock`)
}
